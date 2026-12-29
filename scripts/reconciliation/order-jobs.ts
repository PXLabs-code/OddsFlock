// Resolve only explicitly selected, completed private jobs. Job outputs
// locate originals; they cannot attest to a balance, order or review.
import { address, canonical, integer, requireFact } from '@/features/reconciliation/amount'
import { isCash } from '@/features/reconciliation/model'
import { candidates, type Contract } from '@/features/reconciliation/polygon'
import { seconds, type Archive } from './archive'
import { planId, type Plan } from './jobs'
import { digest, field, lossless, manifestJson, object } from './pages'
import type { OrderMaterials } from './order-bundle'

type StateJob = {
  state: string
  inventoryEvidence: string
  otherAssets: '0'
  liabilities: '0'
}
export type OrderJobs = {
  wallet: string
  end: number
  checked: number
  anchors: string
  additionalNetworks?: string[]
  activity: string
  opening: StateJob
  closing: StateJob
  deployments: { code: string; start: number; through: number }[]
  discover: string[]
  prehistory: { discover: string[] } | { checkpoint: string }
  receipts: string[]
  valuations: { book: string; method: 'bid' | 'mid' }[]
}
function sorted(contracts: Contract[]) {
  return canonical(contracts.map(canonical).sort())
}
export function completedOrderMaterials(db: Archive, pins: OrderJobs, now = seconds()): OrderMaterials {
  const wallet = address(pins.wallet)
  const end = integer(pins.end, 86400)
  integer(now, end)
  integer(pins.checked)
  const read = db.sql.prepare(
    'SELECT j.state,j.checkpoint,j.failure,w.command,w.result,w.completed FROM jobs j JOIN work_items w ON w.job=j.id WHERE j.id=?',
  )
  function job<T extends Plan['task']>(id: string, task: T) {
    requireFact(/^capture\/[a-f0-9]{64}$/.test(id), 'INVALID_JOB')
    const row = read.get(id)
    requireFact(
      row?.state === 'done' &&
        row.failure === null &&
        typeof row.completed === 'number' &&
        integer(row.completed, 1) <= now &&
        typeof row.command === 'string' &&
        typeof row.result === 'string',
      'JOB_NOT_DONE',
    )
    const plan = manifestJson(row.command) as Extract<Plan, { task: T }>
    requireFact(
      plan.task === task &&
        plan.wallet === wallet &&
        plan.period === 'day' &&
        plan.start === end - 86400 &&
        plan.end === end &&
        canonical(plan) === row.command,
      'JOB_SCOPE',
    )
    requireFact(planId(db, plan, row.command) === id, 'PLAN_OR_FORK_CHANGED')
    requireFact(digest(row.result) === row.checkpoint, 'JOB_RESULT_CHANGED')
    return { plan, output: object(manifestJson(row.result)) }
  }
  const anchor = job(pins.anchors, 'anchors').output
  const networks: Record<string, string> = {}
  for (const proof of [
    anchor.network,
    ...(pins.additionalNetworks ?? []).map((id) => job(id, 'anchors').output.network),
  ]) {
    const ref = field(proof)
    const host = db.get(ref).upstream
    requireFact(!networks[host], 'DUPLICATE_PROVIDER')
    networks[host] = ref
  }
  const decimals: Record<string, string> = {}
  const registry = pins.deployments.map(({ code, start, through }): Contract => {
    const { plan, output } = job(code, 'code')
    requireFact(
      output.kind === plan.kind &&
        output.account === candidates[plan.kind] &&
        output.height === plan.height &&
        integer(plan.height, integer(start)) <= integer(through),
      'DEPLOYMENT_JOB',
    )
    const evidence = field(output.ref)
    if (isCash(plan.kind)) {
      const scale = object(output.decimals)
      requireFact(scale.value === '6', 'DECIMALS')
      decimals[evidence] = field(scale.ref)
    }
    return { kind: plan.kind, address: candidates[plan.kind], decimals: 6, evidence, start, through }
  })
  const expectedContracts = sorted(registry)
  function boundary(label: 'opening' | 'closing') {
    const { state, inventoryEvidence, otherAssets, liabilities } = pins[label]
    const { plan, output } = job(state, 'state')
    const ref = object(anchor[label])
    requireFact(
      canonical(plan.anchor) === canonical(ref.anchor) &&
        canonical(output.block) === canonical(plan.anchor) &&
        sorted(plan.registry) === expectedContracts,
      'STATE_JOB',
    )
    return {
      inventoryEvidence,
      otherAssets,
      liabilities,
      block: field(plan.anchor.evidence),
      next: field(ref.next),
      finality: field(ref.finality),
      balances: object(output.proofs) as Record<string, string>,
    }
  }
  const activity = job(pins.activity, 'activity')
  const pages = object(activity.output.pages) as OrderMaterials['pages']
  requireFact(pages.limit === activity.plan.limit, 'ACTIVITY_JOB')
  const transactions = new Set<string>()
  function logs(ids: string[], current: boolean) {
    return ids.flatMap((id) => {
      const { output } = job(id, 'discover')
      requireFact(Array.isArray(output.proofs) && Array.isArray(output.transactions), 'DISCOVERY_JOB')
      if (current) for (const tx of output.transactions) transactions.add(field(tx))
      return output.proofs.map(field)
    })
  }
  const logPages = logs(pins.discover, true)
  const receipts = pins.receipts.map((id) => {
    const { plan, output } = job(id, 'receipt')
    const receipt = object(output.receipt)
    const proof = field(receipt.evidence)
    requireFact(
      sorted(plan.registry) === expectedContracts &&
        plan.tx === receipt.tx &&
        object(object(lossless(db.body(proof))).result).transactionHash === plan.tx &&
        Array.isArray(output.indexDifference) &&
        !output.indexDifference.length &&
        transactions.delete(plan.tx),
      'RECEIPT_JOB',
    )
    return { proof, index: field(output.index) }
  })
  requireFact(!transactions.size, 'MISSING_RECEIPT_JOB')
  const valuations = pins.valuations.map(({ book, method }) => {
    const { plan, output } = job(book, 'book')
    requireFact(output.asset === plan.token && (method === 'bid' || method === 'mid'), 'VALUATION_JOB')
    return { token: plan.token, proof: field(output.book), method }
  })
  const prehistory =
    'checkpoint' in pins.prehistory
      ? { checkpoint: field(pins.prehistory.checkpoint) }
      : { logPages: logs(pins.prehistory.discover, false) }
  return {
    wallet,
    end,
    registry,
    networks,
    decimals,
    pages,
    opening: boundary('opening'),
    closing: boundary('closing'),
    logPages,
    prehistory,
    receipts,
    valuations,
  }
}
