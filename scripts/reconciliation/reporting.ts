import { integer, requireFact } from '@/features/reconciliation/amount'
import { isCash, type Audit } from '@/features/reconciliation/model'
import { consolidate, traceReports } from '@/features/reconciliation/relationships'
import { legs, orderedReceipts } from '@/features/reconciliation/transactions'
import { type verify } from '@/features/reconciliation/verify'
import { Archive } from './archive'
import { reviewer } from './review'
import { restore } from './staging'

// Group raw evidence once per transaction, with separate accounting lines.
// An absent log or token is left null. Never map array position to log index.
export function journal(audit: Audit, report: ReturnType<typeof verify>, offset = 0, limit = 100) {
  const ordered = orderedReceipts(audit)
  requireFact(integer(offset) <= ordered.length && integer(limit, 1) <= 500, 'JOURNAL_RANGE')
  const rows = ordered.slice(offset, offset + limit).map((r) => {
    const raw = new Map(r.orders.map((o) => [o.logIndex, o]))
    const entries = [...r.entries]
      .sort((a, b) => a.index - b.index)
      .map((e) => {
        const { net, gross, fee, tokens } = legs(e)
        const order = e.orderLog === undefined ? null : raw.get(e.orderLog)
        return {
          index: e.index,
          event_type: e.type,
          contract_address: order?.contract ?? null,
          log_index: order?.logIndex ?? null,
          sub_index: order?.fillIndex ?? null,
          order_hash: order?.orderHash ?? null,
          counterparty_address: e.counterparty ?? null,
          market_id: e.market ?? null,
          condition_id: e.condition ?? null,
          token_id: e.token ?? (tokens.length === 1 ? tokens[0].token : null),
          outcome_index: e.outcome ?? null,
          legs: e.legs.map((l) => ({
            asset: l.asset,
            asset_type: isCash(l.asset) ? 'cash' : 'position',
            quantity: l.delta,
          })),
          cash_amount: net,
          gross_before_fee: gross,
          fee_amount: fee,
          execution_price: e.price ?? null,
          attribution: e.transfer ?? null,
          evidence_reference: e.evidence,
          aggregate: !!e.aggregate,
        }
      })
    return {
      block_number: r.block.number,
      block_hash: r.block.hash,
      block_timestamp: r.block.at,
      transaction_hash: r.tx,
      transaction_index: r.transactionIndex,
      raw_movements: r.transfers,
      raw_orders: r.orders,
      entries,
      evidence_reference: r.evidence,
    }
  })
  return {
    chain_id: audit.chainId,
    wallet_address: audit.wallet,
    accounting_version: report.version,
    created_at: report.verifiedAt,
    verification_status: report.status,
    data_source: 'Polygon receipt and reviewed ledger',
    since: audit.start,
    cutoff: audit.end,
    offset,
    next: offset + rows.length < ordered.length ? offset + rows.length : null,
    total: ordered.length,
    rows,
  }
}
export function trace(db: Archive, manifest: { ids: string[]; control?: string }) {
  const { ids, control } = manifest
  requireFact(
    Array.isArray(ids) && ids.length > 0 && ids.length <= 1000 && new Set(ids).size === ids.length,
    'TRACE_SCOPE',
  )
  const reports = ids.map((id) => {
    const { bundle, report } = restore(db, id)
    requireFact('ledger' in report && report.status !== 'INVALID', 'INVALID_ACCOUNT')
    if (control !== undefined)
      requireFact(
        control && reviewer(db, bundle, report.verifiedAt)(control, 'ownership'),
        'OWNERSHIP_UNPROVEN',
      )
    return report
  })
  const graph = traceReports(reports)
  const group =
    control === undefined
      ? null
      : consolidate(reports, control, (id, purpose) => id === control && purpose === 'ownership')
  return { ids, graph, group }
}
