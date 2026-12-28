import { safe } from '@/lib/accounting'
import { check } from '@/services/polymarket/fields'
import { tradePage } from '@/services/polymarket/trades'
import type { PublicReads } from '@/services/polymarket/source'
import { unit, type WalletProof } from '@/types/model'

import { buyPageSize as pageSize, fingerprint, maxBuyPages } from '@/features/leaderboard/integrity'

// Both keyset walks must close. A position's current last_event_at, average
// entry price and remaining size never enter the denominator.
function buyPage(raw: unknown) {
  const source = raw as { data?: unknown; pagination?: { has_more?: unknown; limit?: number } }
  const data = source?.data
  check(typeof source?.pagination?.has_more === 'boolean')
  check(Array.isArray(data) && data.every((row) => row?.type === 'TRADE' && row?.side === 'BUY'))
  check(
    source.pagination.limit === undefined ||
      (Number.isInteger(source.pagination.limit) &&
        source.pagination.limit > 0 &&
        source.pagination.limit <= pageSize &&
        data.length <= source.pagination.limit),
  )
  const page = tradePage(raw)
  for (const [i, row] of page.rows.entries()) {
    if (row.reportedAmount === undefined || row.reportedAmount / unit !== data[i].usdc_size)
      row.reportedAmount = undefined
  }
  return page
}

export async function purchases(
  reads: PublicReads,
  user: string,
  start: number,
  cutoff: number,
  deadline: number,
) {
  const pages: WalletProof['pages'] = []
  const entries = new Map<string, number>()
  let buyMicro = 0,
    buyCount = 0,
    verifiedPages = 0
  // Reconcile by identity, not just total. A dropped fill and an extra fill
  // for the same amount must not cancel each other out.
  for (const direction of ['DESC', 'ASC'] as const) {
    const verifying = direction === 'ASC'
    let before = verifying ? start : cutoff
    const cursors = new Set<string>()
    const params: Record<string, string> = {
      user,
      type: 'TRADE',
      side: 'BUY',
      start: String(start + 1),
      end: String(cutoff),
      sort_by: 'TIMESTAMP',
      sort_direction: direction,
      limit: String(pageSize),
    }
    for (let i = 0; ; i++) {
      if (i >= maxBuyPages) return { reason: '成交分页未读完' }
      const { value } = await reads.read('activity', params, deadline, buyPage, false, 'buys-v1')
      if (i && !value.rows.length) return { reason: '成交分页未读完' }
      let amount = 0
      const lines = []
      for (const f of value.rows) {
        if (f.owner !== user) return { reason: '成交归属不符' }
        if (f.at > cutoff || f.at <= start || (verifying ? f.at < before : f.at > before))
          return { reason: '成交时段异常' }
        before = f.at
        // Public transfers and fee-free notional can differ. Do not infer
        // fees or substitute price * shares for an unavailable transfer.
        if (!f.reportedAmount || f.reportedAmount <= 0 || f.priceMicro <= 0)
          return { reason: '买入金额缺失' }
        const id = [f.transaction, f.condition, f.token, f.at, f.priceMicro, f.sizeMicro].join('/')
        if (verifying) {
          if (entries.get(id) !== f.reportedAmount) return { reason: '买入记录不一致' }
          entries.delete(id)
        } else {
          if (entries.has(id)) return { reason: '成交标识重复' }
          entries.set(id, f.reportedAmount)
          lines.push([id, f.reportedAmount])
          amount = safe(amount + f.reportedAmount)
        }
      }
      if (verifying) verifiedPages++
      else {
        pages.push({ count: value.rows.length, amount, digest: await fingerprint(lines) })
        buyMicro = safe(buyMicro + amount)
        buyCount += value.rows.length
      }
      if (!value.next) break
      if (cursors.has(value.next)) return { reason: '成交分页重复' }
      cursors.add(value.next)
      params.cursor = value.next
    }
    if (!buyMicro) return { reason: '期内无买入' }
  }
  if (entries.size) return { reason: '买入记录不一致' }
  return { buyMicro, buyCount, pages, verifiedPages }
}
