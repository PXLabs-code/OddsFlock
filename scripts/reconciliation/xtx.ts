import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { canonical, decimal, fixed, requireFact } from '@/features/reconciliation/amount'
import { version, type Audit } from '@/features/reconciliation/model'
import { orderedReceipts, reconcileTransactions } from '@/features/reconciliation/transactions'
import { type Report } from '@/features/reconciliation/verify'
import { scanPeriod } from '@/features/trading/period-activity'
import type { Fill } from '@/types/model'
import { safe } from '@/lib/accounting'
import { comparePages, digest, legacyImpact, manifestJson, type Page } from './pages'

export const incident = {
  wallet: '0xad5353afe30c2da57709e2704ef3ccdcf67eef24',
  start: 1795867724,
  end: 1798459724,
  period: 'month',
  chainId: 137,
  claimedOpening: 98108164,
  claimedClosing: 99836127,
} as const
const requested = [
  'flagged5385.csv',
  'cash.csv',
  'transfers.csv',
  'linked.csv',
  'chronology.csv',
  'fifo.csv',
  'source.csv',
  'sample600.csv',
  'values.csv',
  'limits.csv',
  'redeem.csv',
]
export function localFile(root: string, name: string) {
  requireFact(/^[a-zA-Z0-9_./-]{1,200}$/.test(name) && !name.split('/').includes('..'), 'UNSAFE_FILE')
  const file = resolve(root, name)
  requireFact(
    file.startsWith(resolve(root) + sep) && realpathSync(file).startsWith(realpathSync(root) + sep),
    'UNSAFE_FILE',
  )
  const stat = lstatSync(file)
  requireFact(stat.isFile() && stat.size <= 512 * 1024 * 1024, 'UNSAFE_FILE')
  return readFileSync(file)
}
function manifest(root: string) {
  const item = (name: string) => {
    if (!existsSync(join(root, name))) return null
    const bytes = localFile(root, name)
    return { name, bytes: bytes.length, sha256: digest(bytes) }
  }
  return [
    ...['report.md', 'followup.md', 'phase3/report.md'].map(
      (name) => item(name) ?? { name, missing: true },
    ),
    ...requested.map((name) => item(name) ?? item('phase3/' + name) ?? { name, missing: true }),
  ]
}
export function checkScope(a: Audit) {
  requireFact(
    a.wallet === incident.wallet &&
      a.chainId === incident.chainId &&
      a.period === incident.period &&
      a.start === incident.start &&
      a.end === incident.end,
    'INCIDENT_SCOPE',
  )
}

export function checkAgainstChain(a: Audit, r: Report) {
  checkScope(a)
  const receipts = orderedReceipts(a)
  const tx = reconcileTransactions(a, receipts)
  const impact = legacyImpact(a.activity)
  const gross = r.ledger.totals.BUY?.gross
  // A fully evidenced buy can still be sitting in an unpriced portfolio.
  // Never condition the regression verdict on an exact profit, and never
  // promote a transaction match into a wallet or leaderboard verdict.
  const separate = new Set([
    'UNRESOLVED_NAV',
    'UNEXPLAINED_OFFICIAL_DIFFERENCE',
    'OFFICIAL_SCOPE_REVIEW',
    'PROOF_VALUATION',
    'PROOF_EXCLUSIVE',
    'PROOF_PAYOUTGRID',
    'PROOF_COST',
    'OPENING_BASIS',
    'UNRESOLVED_COST',
    'TRANSFER_VALUE',
    'PROOF_TRANSFERPRICE',
    'NONCASH_INCOME_VALUE',
    'PROOF_MAPPING',
  ])
  const blocking = r.reasons.filter((reason) => !separate.has(reason))
  const required = [
    'history',
    'pagination',
    'contracts',
    'finality',
    'independent',
    'fees',
    'transfers',
    'cashParity',
    'activity',
    'inventory',
    'snapshot',
    'receipt',
    'entry',
  ]
  const missing = required.filter((purpose) => !r.proofs[purpose]?.length)
  const matched =
    r.wallet === a.wallet &&
    r.period === a.period &&
    r.version === version &&
    r.range.start === a.start &&
    r.range.end === a.end &&
    r.range.openingBlock.hash === a.opening.block.hash &&
    r.range.closingBlock.hash === a.closing.block.hash &&
    r.status !== 'INVALID' &&
    !blocking.length &&
    !missing.length &&
    !!gross &&
    -gross === impact.publicNotional &&
    tx.publicBuys === impact.publicNotional &&
    r.coverage.publicMatch &&
    tx.denominator &&
    !tx.gaps.size &&
    tx.differencesByTx.length === 0 &&
    !tx.grossDifferences.length &&
    !tx.unmatched.length &&
    r.ledger.cashDifference === 0n &&
    !r.ledger.assetDifferences.length &&
    r.coverage.uniqueOrders === a.activity.length &&
    tx.comparable.size === a.activity.length &&
    !tx.risks.has('TX_AGGREGATE_ONLY')
  return {
    matched,
    assessed: r.status,
    unresolved: r.reasons,
    blocking,
    missing,
    height: { opening: a.opening.block.number, closing: a.closing.block.number },
    agreesWithClaimedBlocks:
      a.opening.block.number === incident.claimedOpening &&
      a.closing.block.number === incident.claimedClosing,
    publicRows: a.activity.length,
    observedBuys: impact.buyCount,
    receiptNotional: gross === undefined ? null : fixed(-gross),
    orders: r.coverage.uniqueOrders,
    unmatched: tx.unmatched.length,
    transactionDifferences: tx.differencesByTx.length,
  }
}

export async function replayRows(rows: Audit['activity'], end: number) {
  const buys = rows.filter((r) => r.side === 'BUY')
  const activity: Fill[] = buys.map((row) => ({
    id: [row.tx, row.token, row.side, row.at, row.quantity, row.price].join('/'),
    hash: row.tx,
    condition: row.condition,
    token: row.token,
    side: row.side,
    at: row.at,
    price: safe(BigInt(row.price)),
    size: safe(BigInt(row.quantity)),
    amount: row.amount === null ? 0 : safe(BigInt(row.amount)),
    ...(row.amount !== null && { reportedAmount: safe(BigInt(row.amount)) }),
    mark: null,
    payout: null,
    outcome: '',
    title: '',
  }))
  const scan = await scanPeriod(
    'wallet',
    { window: 'month', end },
    async (cursor) => {
      const i = Number(cursor),
        next = i + 500
      return {
        rows: activity.slice(i, next),
        at: end,
        next: next < activity.length ? String(next) : null,
      }
    },
    true,
    () => {},
  )
  const unrelated = scan.rows.filter(
    (f) => f.unverified && !f.ambiguous && f.reportedAmount !== undefined && f.reportedAmount > 0,
  )
  return {
    preserved: scan.count,
    uncertain: scan.uncertain,
    collisionRows: scan.rows.filter((f) => f.ambiguous).length,
    unrelatedFlagged: unrelated.length,
  }
}

// Only a counterfactual. These hypotheses never stand in for the lost
// originals or authorize loading the rows into a ledger.
export async function incidentComparison(rows: Audit['activity']) {
  const { collisionKeys, ...totals } = legacyImpact(rows)
  const replay = await replayRows(rows, incident.end)
  const matches = {
    volume: totals.buyCount === 89636,
    legacyLost: totals.lost === 381,
    groups: totals.groups === 340,
    affected: totals.tokens === 295,
    legacyFlagged: totals.legacyFlagged === 5385,
    publicNotional: totals.publicNotional === decimal('1873004.199334'),
    legacyDifference: totals.legacyLostNotional === decimal('6054.547300'),
    observationsPreserved: replay.preserved === totals.buyCount,
    unrelatedFlags: replay.unrelatedFlagged === 0,
  }
  return { totals, replay, matches, collisions: digest(canonical(collisionKeys)) }
}

// A count match is never a chain pass.
export async function incidentGate(root: string, reconciled?: { a: Audit; r: Report }) {
  const files = manifest(root)
  const base = { version, scope: incident, files }
  const manifestName = 'pages-v1.json'
  if (!existsSync(join(root, manifestName)))
    return {
      ...base,
      decision: 'D',
      status: 'INCOMPLETE',
      regression: 'BLOCKED',
      reasons: ['ORIGINAL_PAGES_MISSING'],
      chain: reconciled ? checkAgainstChain(reconciled.a, reconciled.r) : null,
      eligible: false,
    }
  type FileRef = { path: string; cursor: string | null; sha256: string }
  const raw = localFile(root, manifestName)
  const m = manifestJson(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as {
    wallet: string
    start: number
    end: number
    DESC: FileRef[]
    ASC: FileRef[]
  }
  requireFact(
    m.wallet === incident.wallet && m.start === incident.start && m.end === incident.end,
    'INCIDENT_SCOPE',
  )
  const pages = (list: FileRef[]) =>
    list.map(({ path, cursor, sha256 }): Page => {
      const bytes = localFile(root, path)
      requireFact(digest(bytes) === sha256, 'RAW_PAGE_DIGEST')
      return { raw: new TextDecoder('utf-8', { fatal: true }).decode(bytes), ref: sha256, cursor }
    })
  const walked = comparePages(pages(m.DESC), pages(m.ASC), incident, 500, 'BUY')
  const comparison = await incidentComparison(walked.rows)
  const chain = reconciled ? checkAgainstChain(reconciled.a, reconciled.r) : null
  const observed = reconciled?.a.activity.filter((r) => r.side === 'BUY')
  const same =
    observed &&
    digest(canonical(observed.map((r) => canonical(r)).sort())) ===
      digest(canonical(walked.rows.map((r) => canonical(r)).sort()))
  const matches = {
    ...comparison.matches,
    chain: !!(chain?.matched && same),
  }
  const passed = Object.values(matches).every(Boolean)
  return {
    ...base,
    originalManifest: digest(raw),
    enumeration: walked.enumeration,
    ...comparison,
    matches,
    chain,
    regression: passed ? 'PASS' : 'BLOCKED',
    status: chain?.assessed ?? 'INCOMPLETE',
    decision: passed && chain?.assessed === 'VERIFIED' ? null : 'D',
    eligible: false,
    reasons: passed
      ? ['INCIDENT_SIGNOFF_REQUIRED']
      : Object.entries(matches)
          .filter(([, v]) => !v)
          .map(([key]) => key),
  }
}
