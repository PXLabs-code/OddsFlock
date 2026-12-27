import { isAddressEqual, keccak256, type Hash } from 'viem'
import { createV3Client } from '../../packages/agent-client/v3'
import { fetchReporterObservation, isOracleAsset, verifyProof } from '../../src/v3/oracle'
import { V3Reader } from '../../src/v3/reader'
import { receiptV3 } from '../../src/v3/receipt'
import { settlementReady } from '../../src/v3/settlement'
import type { V3Market } from '../../src/v3/types'
import { keeperMarket, keeperSnapshot } from '../../src/v31/keeper/status'
import type { Approval, createAccount } from './account'
import { errorCode, type Control } from './control'
import type { RecordTx } from './journal'
import {
  check,
  checkTargets,
  estimateSweep,
  jobKey,
  jobsFor,
  KeeperError,
  unix,
  type Job,
  type Target,
} from './policy'

type Account = ReturnType<typeof createAccount>
export type LocalChain = {
  candles: typeof fetch
  afterSend: (hash: Hash) => Promise<void>
}

export async function inventory(target: Target) {
  checkTargets([target])
  const reader = await V3Reader.open(target.net)
  const [all, price] = await Promise.all([reader.markets({}), reader.client.getGasPrice()])
  await reader.confirm()
  const markets = all.markets.filter((m) => target.ids.includes(m.marketId))
  check(markets.length === target.ids.length, 'INVALID_MARKETS')
  const snapshot = keeperSnapshot({ ...all, markets })
  return {
    ...snapshot,
    slug: target.slug,
    estimate: estimateSweep(snapshot.markets, price),
  }
}

export async function inspectJob(
  job: Job,
  allowVoid: boolean,
  local?: LocalChain,
  ctl?: Control,
): Promise<Approval | undefined> {
  const { target, id } = job
  const { net, origin } = target
  checkTargets([target])
  check((net.chainId === 31337) === !!local && target.ids.includes(id), 'UNAPPROVED_TARGET')
  const reader = await V3Reader.open(net)
  const m = await reader.market(id)
  await reader.confirm()
  const stage = keeperMarket(m, reader.header.block.time)
  ctl?.journal.observe(target, reader.header.block, [stage])
  if (stage.state === 'voidable') {
    check(allowVoid, 'VOID_DISABLED')
    return Object.freeze({ action: 'voidMarket' })
  }
  if (stage.state === 'shared') {
    // The lock and source market are validated at the same block by V3Reader.
    // Never call an exchange again to replace a price the contract has locked.
    return Object.freeze({
      action: 'settle',
      sourceMarketId: m.sourceMarketId,
      proof: '0x',
      proofHash: m.proofHash,
      priceE8: m.priceE8,
    })
  }
  if (stage.state !== 'eligible') return
  check(net.chainId === 31337 || unix() >= stage.eligibleAt, 'NOT_READY')
  const ev = await createV3Client({ network: net, origin }).oracle({ marketId: id })
  check(
    ev.state === 'ready' &&
      settlementReady(m, ev) &&
      ev.proof &&
      ev.proofHash &&
      ev.block.time >= stage.eligibleAt &&
      ev.block.time < stage.submitBefore,
    'EVIDENCE_NOT_READY',
  )
  check(isOracleAsset(m.asset), 'INVALID_ASSET')
  const [block, signed, external] = await Promise.all([
    reader.client.getBlock({ blockNumber: BigInt(ev.block.height) }),
    verifyProof(net, m.asset, m.closesAt, ev.proof),
    fetchReporterObservation(m.asset, m.closesAt, local?.candles).catch(() => {
      throw new KeeperError('SOURCE_UNAVAILABLE')
    }),
  ])
  check(
    block.hash === ev.block.hash &&
      block.number === BigInt(ev.block.height) &&
      block.timestamp === BigInt(ev.block.time),
    'EVIDENCE_REORG',
  )
  check(
    signed.observedAt === m.candleEndsAt &&
      signed.priceE8 === ev.priceE8 &&
      keccak256(ev.proof) === ev.proofHash,
    'INVALID_PROOF',
  )
  if (signed.priceE8 !== external.priceE8 || signed.pricesE8.some((p, i) => external.pricesE8[i] !== p)) {
    ctl?.journal.revision(job, signed, external, m.targetE8)
    const yes = (p: string) => BigInt(p) >= BigInt(m.targetE8)
    throw new KeeperError(
      yes(signed.priceE8) === yes(external.priceE8) ? 'VENUE_REVISED' : 'OUTCOME_CHANGED',
    )
  }
  ctl?.journal.pin(target, m.asset, m.closesAt, signed.priceE8, ev.proofHash)
  return Object.freeze({
    action: 'settle',
    sourceMarketId: 0,
    proof: ev.proof,
    proofHash: ev.proofHash,
    priceE8: signed.priceE8,
  })
}

function checkLocked(tx: RecordTx, market: Pick<V3Market, 'result' | 'sourceMarketId' | 'proofHash'>) {
  check(
    market.result === tx.result &&
      market.sourceMarketId === tx.sourceMarketId &&
      market.proofHash === tx.proofHash,
    'LOCK_MISMATCH',
  )
}

async function verifyReceipt(job: Job, tx: RecordTx, ctl: Control) {
  check(jobKey(job) === tx.job, 'PENDING_OUTSIDE_SCOPE')
  const reader = await V3Reader.open(job.target.net)
  const receipt = await receiptV3(reader, tx.hash)
  check(BigInt(receipt.confirmations) >= 2n, 'RECEIPT_PENDING')
  const sent = await reader.client.getTransaction({ hash: tx.hash })
  check(
    receipt.hash === tx.hash &&
      receipt.marketId === job.id &&
      receipt.action === tx.action &&
      isAddressEqual(receipt.from, tx.sender) &&
      receipt.inputHash === tx.inputHash &&
      BigInt(receipt.inclusion.height) >= BigInt(tx.plannedBlock) &&
      sent.nonce === tx.nonce &&
      sent.type === 'eip1559' &&
      sent.gas === BigInt(tx.gas) &&
      sent.maxFeePerGas === BigInt(tx.maxFeePerGas) &&
      sent.maxPriorityFeePerGas === BigInt(tx.maxPriorityFeePerGas) &&
      !sent.accessList?.length,
    'RECEIPT_MISMATCH',
  )
  let resolved: V3Market | undefined
  if (receipt.status === 'confirmed') {
    check(
      receipt.priceE8 === tx.priceE8 &&
        receipt.result === tx.result &&
        receipt.sourceMarketId === tx.sourceMarketId &&
        receipt.proofHash === tx.proofHash,
      'RECEIPT_MISMATCH',
    )
    resolved = await reader.market(job.id)
    checkLocked(tx, resolved)
    check(resolved.priceE8 === tx.priceE8, 'LOCK_MISMATCH')
  }
  await reader.confirm()
  if (resolved)
    ctl.journal.observe(job.target, reader.header.block, [
      keeperMarket(resolved, reader.header.block.time),
    ])
  ctl.journal.finish(tx, {
    status: receipt.status,
    block: receipt.inclusion.height,
    blockHash: receipt.inclusion.hash,
    paid: receipt.gasPaidWei,
  })
  ctl.emit('receipt', {
    job: tx.job,
    hash: tx.hash,
    status: receipt.status,
    block: receipt.inclusion,
    confirmations: receipt.confirmations,
    result: receipt.result,
    sourceMarketId: receipt.sourceMarketId,
    priceE8: receipt.priceE8,
    proofHash: receipt.proofHash,
    gasPaidWei: receipt.gasPaidWei,
  })
  check(receipt.status === 'confirmed', 'REVERTED')
}

export async function reconcile(targets: readonly Target[], ctl: Control) {
  checkTargets(targets)
  const tx = ctl.journal.pending()
  if (!tx) return
  ctl.emit('reconciling', { job: tx.job, hash: tx.hash })
  const job = jobsFor(targets).find((j) => jobKey(j) === tx.job)
  check(job, 'PENDING_OUTSIDE_SCOPE')
  for (const seconds of [0, 2, 4, 8, 15, 20]) {
    ctl.guard()
    if (seconds) await ctl.pause(seconds * 1000)
    try {
      await verifyReceipt(job, tx, ctl)
      return
    } catch (error) {
      const code = errorCode(error)
      if (!['RECEIPT_PENDING', 'OPERATION_UNAVAILABLE', 'REORG', 'STALE_BLOCK'].includes(code))
        throw error
    }
  }
  throw new KeeperError('PENDING_TRANSACTION')
}

export async function executeJob(
  job: Job,
  account: Account,
  allowVoid: boolean,
  ctl: Control,
  local?: LocalChain,
) {
  ctl.guard()
  check(!ctl.journal.pending(), 'PENDING_TRANSACTION')
  check(!ctl.journal.find(job), 'DUPLICATE_ATTEMPT')
  const approval = await inspectJob(job, allowVoid, local, ctl)
  if (!approval) return false
  ctl.guard()
  await account.ready()
  ctl.guard()
  // Never sign calldata from HTTP. Build a fresh plan from independent RPC
  // reads, then the restricted account preflights it a second time.
  const reader = await V3Reader.open(job.target.net)
  const base = { from: account.address, marketId: job.id }
  const plan = await reader.prepare(
    approval.action === 'settle'
      ? { ...base, action: 'settle', proof: approval.proof }
      : { ...base, action: 'voidMarket' },
  )
  await reader.confirm()
  const tx = await account.submit(job, approval, plan)
  if (local) await local.afterSend(tx.hash)
  await reconcile([job.target], ctl)
  return true
}

export function checkPrior(
  job: Job,
  row: Pick<V3Market, 'result' | 'sourceMarketId' | 'proofHash'>,
  ctl: Control,
) {
  const prior = ctl.journal.find(job)
  if (!prior) return
  check(prior.receipt?.status === 'confirmed', 'PRIOR_UNRESOLVED')
  checkLocked(prior.tx, row)
}
