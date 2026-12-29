import { type Wire, validateWire } from '@/features/reconciliation/publications'
import { ticket, validTape, type Tape } from '@/features/reconciliation/signals'
import type { RecordLine, Strategy } from './engine'

// A preview uses the same wallet, integrity and freshness checks as a local
// plan. It is never an execution input or a checkpoint for a new plan.
export async function checkedOrders(wire: Wire<Tape>, address: string, now: number): Promise<Wire<Tape>> {
  switch (wire?.status) {
    case 'PENDING':
    case 'INCOMPLETE':
    case 'STALE':
      return { status: wire.status }
    case 'VERIFIED':
      if ((await validateWire(wire, ticket(address), now, validTape)) && wire.frame.cutoff <= now)
        return wire
  }
  return { status: 'INVALID' }
}

// Both paths still enforce tapeAfter before accepting any rows. Distinguish
// an older publication from one that no longer covers our last checkpoint.
export function requireCoverage(
  wire: Wire<Tape>,
  checked: number,
): asserts wire is Extract<Wire<Tape>, { status: 'VERIFIED' }> {
  if (wire.status !== 'VERIFIED') throw Error('ORDERS_' + wire.status)
  if (wire.frame.cutoff < checked) throw Error('ORDERS_BEHIND')
  if (wire.frame.start > checked) throw Error('ORDERS_GAP')
}

export function orderWarning(code: string) {
  switch (code) {
    case 'ORDERS_PENDING':
      return '暂无已核验订单数据，等待发布。'
    case 'ORDERS_STALE':
      return '已核验订单数据已过期，等待更新。'
    case 'ORDERS_INVALID':
      return '订单数据未通过核验，等待更新。'
    case 'ORDERS_BEHIND':
      return '已核验订单数据早于本轮起点或上次同步时间，等待更新。'
    case 'ORDERS_GAP':
      return '订单数据有缺口，正在等待补齐。若先暂停再继续，将从继续时起跟随，不再补单。'
    case 'SIGNALS_PENDING':
      return '已核验订单或盘口暂不可用，等待更新。'
    default:
      return '本次同步失败，保留上次记录，稍后重试。'
  }
}

// Hosted history is limited. Count only actual copied fills, never manual
// trades, exits, skipped orders or records from before a resume.
export function hasRecentFollow(history: RecordLine[], id: string, since: number, checked: number) {
  return history.some(
    (e) =>
      e.target === id &&
      e.sourceAt !== undefined &&
      e.sourceAt > since &&
      e.sourceAt <= checked &&
      (e.shares ?? 0) > 0 &&
      (e.action.startsWith('跟随买入') || e.action.startsWith('跟随卖出')),
  )
}

export function orderStatus({
  paused,
  since,
  checked,
  filled,
  warning,
}: Pick<Strategy, 'paused' | 'since' | 'checked' | 'warning'> & { filled: boolean }) {
  if (paused) return { label: '已暂停', detail: '暂停期间不跟随新订单。' }
  // Creation and resume both set the checkpoint to the current time. Only
  // later progress means a new interval was actually checked.
  if (checked <= since)
    return {
      label: warning ? '等待数据' : '等待核验',
      detail: '计划已保存，本轮尚无跟单买卖。',
    }
  return {
    label: warning ? '等待恢复' : filled ? '已有模拟成交' : '已同步',
    detail: filled ? (warning ? '本轮已有跟单成交。' : '') : '近期记录中暂无本轮跟单成交。',
    through: checked,
  }
}
