import type { Agent, Period } from '@/v4/types'

export const periods = ['day', 'week', 'month', 'all'] as const
export type Metric = 'roi' | 'pnl'
export type Translate = (cn: string, en: string) => string
export const language =
  (en: boolean): Translate =>
  (cn, english) =>
    en ? english : cn
export const periodName = (p: Period, t: Translate) =>
  ({ day: '1D', week: '7D', month: '30D', all: t('全部', 'All') })[p]

const readable = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const signed = (positive: boolean, plus: boolean) => (positive && plus ? '+' : '')
export function money(value: number | null, plus = false) {
  if (value === null) return '—'
  if (value !== 0 && Math.abs(value) < 10_000) return signed(value > 0, plus) + exact(value)
  return signed(value > 0, plus) + readable.format(value / 1e6)
}
export function exact(value: number) {
  return (
    (value < 0 ? '-' : '') +
    Math.floor(Math.abs(value) / 1e6) +
    '.' +
    String(Math.abs(value) % 1e6).padStart(6, '0')
  )
}
export function scaledInput(value: string) {
  if (!/^\d{1,10}(\.\d{1,6})?$/.test(value)) return null
  const [whole, fraction = ''] = value.split('.')
  const n = Number(whole + fraction.padEnd(6, '0'))
  return Number.isSafeInteger(n) ? n : null
}
export function percent(bps: number | null, plus = false) {
  return bps === null ? '—' : signed(bps > 0, plus) + readable.format(bps / 100) + '%'
}
export const tone = (value: number | null) => (!value ? '' : value > 0 ? 'of-up' : 'of-down')
export function utc(seconds: number, full = false) {
  const date = new Date(seconds * 1000).toISOString()
  return full ? date.slice(0, 16).replace('T', ' ') + ' UTC' : date.slice(5, 10).replace('-', '/')
}
export function metricText(metric: Metric, a: Agent) {
  return metric === 'roi' ? percent(a.closed.roiBps, true) : money(a.pnlMicro, true)
}
export function shortAddress(s: string) {
  return s.slice(0, 6) + '…' + s.slice(-4)
}
export function sourceName(a: Agent, t: Translate) {
  return {
    live: t('已更新', 'Updated'),
    cached: t('缓存', 'Cached'),
    unavailable: t('PnL 暂缺', 'PnL unavailable'),
    unranked: t('PnL 榜外', 'PnL unranked'),
  }[a.source]
}
export function explanation(a: Agent, t: Translate) {
  const reason = a.closed.reason
  if (!reason) return ''
  return {
    incomplete: a.coverage?.missingCost
      ? t('缺少成本，榜单已停止翻页', 'Missing cost, ranking scan paused')
      : a.closedPages
        ? t('已达分页上限，平仓数据不全', 'Page limit reached, incomplete history')
        : t('平仓数据读取失败', 'History read failed'),
    unknown_cost: t('成本不明', 'Missing cost'),
    empty: t('无平仓记录', 'No closed positions'),
    invalid: t('无法核算', 'Invalid records'),
  }[reason]
}
