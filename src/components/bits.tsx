import { riskValid } from '@/features/copy-trading/engine'
import * as Dialog from '@radix-ui/react-dialog'
import { X, Star, ArrowUpRight, ShieldCheck } from 'lucide-react'
import type { ReactNode } from 'react'
import { Avatar, Flight } from '@/components/art'
import { key, type Target, type Rules, unit, type Row } from '@/types/model'
import { valid } from '@/features/copy-trading/simulation'
import type { Accounts } from '@/features/dashboard/data'
import { exactMoney } from '@/features/reconciliation/public-view'

export const short = (address: string) => address.slice(0, 6) + '…' + address.slice(-4)
export const name = (t: Target) => (/^0x[\da-f]{40}$/i.test(t.name) ? short(t.name) : t.name)
export function localStamp(seconds: number) {
  const d = new Date(seconds * 1000)
  const two = (n: number) => String(n).padStart(2, '0')
  return {
    date: [d.getFullYear() % 100, d.getMonth() + 1, d.getDate()].map(two).join('-'),
    clock: [d.getHours(), d.getMinutes(), d.getSeconds()].map(two).join(':'),
  }
}
export function time(seconds: number) {
  const { date, clock } = localStamp(seconds)
  return date.replaceAll('-', '\u2011') + ' ' + clock.slice(0, 5)
}
const money = (n: number, d = 2) =>
  Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })
export const usd = (n: number, d = 2) => (n < 0 ? '−' : '') + '$' + money(n, d)
export const micro = (n: number, d = 2) => usd(n / unit, d)
export const qty = (n: number) => (n / unit).toLocaleString('en-US', { maximumFractionDigits: 6 })
export const price = (n: number) => Number((n / 10000).toFixed(4)) + '¢'
export function Gain({
  value,
  rate = false,
  d = 2,
}: {
  value: number | null
  rate?: boolean
  d?: number
}) {
  if (value === null) return <strong>—</strong>
  return (
    <strong className={value > 0 ? 'gain' : value < 0 ? 'loss' : ''}>
      {value < 0 ? '−' : value > 0 ? '+' : ''}
      {rate ? money(value * 100, d) + '%' : usd(Math.abs(value), d)}
    </strong>
  )
}
export function Portrait({ t, size = 42 }: { t: Target; size?: number }) {
  if (t.source === 'wallet') return <Avatar id={t.address} size={size} />
  const tone = ['#149bea', '#cf5295', '#4b73f5', '#ee9923', '#0baca1', '#8661dc'][
    parseInt(t.address.slice(2, 4), 16) % 6
  ]
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" color={tone}>
      <circle cx="24" cy="24" r="24" fill="currentColor" opacity=".17" />
      <path fill="currentColor" d="M7 41Q9 34 24 34T41 41Q24 55 7 41M23 6h2v8h-2z" />
      <circle cx="24" cy="6" r="3" fill="currentColor" />
      <rect x="5" y="18" width="38" height="13" rx="5" fill="currentColor" />
      <rect x="9" y="12" width="30" height="24" rx="9" fill="#fff" stroke="currentColor" />
      <rect x="12" y="16" width="24" height="16" rx="6" fill="#102345" />
      <path stroke="#55eeff" strokeWidth="3.2" strokeLinecap="round" d="M19 23v2m10-2v2" />
      <path d="M18 39l6 6 6-6" fill="#fff" />
    </svg>
  )
}
export function Identity({ t, children }: { t: Target; children?: ReactNode }) {
  return (
    <div className="identity">
      <Portrait t={t} />
      <div>
        <b title={t.name}>{name(t)}</b>
        <small>{short(t.address)}</small>
      </div>
      {children}
    </div>
  )
}
export function StarButton({ t, a }: { t: Target; a: Accounts }) {
  const active = a.saved.stars.some((x) => key(x) === key(t))
  return (
    <button
      className={'icon' + (active ? ' starred' : '')}
      title={active ? '取消收藏' : '收藏'}
      aria-label={(active ? '取消收藏 ' : '收藏 ') + name(t)}
      aria-pressed={active}
      disabled={a.cloud.hosted && a.cloud.busy}
      onClick={() =>
        a.cloud.hosted
          ? void a.cloud.command({
              action: 'favorite',
              target: { name: t.name, address: t.address, source: t.source },
              enabled: !active,
            })
          : a.save((s) => ({
              ...s,
              stars: active
                ? s.stars.filter((x) => key(x) !== key(t))
                : [{ name: t.name, address: t.address, source: t.source }, ...s.stars],
            }))
      }
    >
      <Star size={16} fill={active ? 'currentColor' : 'none'} />
    </button>
  )
}
export function Spark({ values }: { values: number[] }) {
  if (values.length < 2) return <span className="muted">—</span>
  const min = Math.min(...values),
    max = Math.max(...values)
  const points = values
    .map((n, i) =>
      [(i * 128) / (values.length - 1), max === min ? 17 : 32 - (28 * (n - min)) / (max - min)].join(','),
    )
    .join(' ')
  return (
    <svg
      aria-label="周期收益走势"
      role="img"
      className={values.at(-1)! >= values[0] ? 'gain' : 'loss'}
      viewBox="0 0 130 36"
      width="124"
      height="36"
    >
      <polyline
        points={points}
        strokeWidth="2.3"
        fill="none"
        stroke="currentColor"
        strokeLinejoin="round"
      />
    </svg>
  )
}
export function Modal({
  title,
  close,
  children,
}: {
  title: string
  close: () => void
  children: ReactNode
}) {
  return (
    <Dialog.Root
      open
      onOpenChange={(v) => {
        if (!v) close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="discovery-overlay" />
        <Dialog.Content aria-describedby={undefined} className="discovery dx-modal">
          <div className="split">
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Close className="icon" aria-label="关闭">
              <X size={19} />
            </Dialog.Close>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
export function RowGain({ row, rate = false }: { row: Row; rate?: boolean }) {
  const verified = row.audit
  if (!verified) return <Gain value={rate ? row.roi : row.pnl} rate={rate} />
  if (rate && !verified.denominator) return <strong>—</strong>
  const amount = BigInt(verified.economic)
  return (
    <strong className={amount > 0n ? 'gain' : amount < 0n ? 'loss' : ''}>
      {amount > 0n ? '+' : ''}
      {exactMoney(verified.economic, rate ? verified.denominator! : undefined)}
    </strong>
  )
}
export function Stats({ row, period }: { row: Row; period: string }) {
  return (
    <div className="numbers">
      <div>
        {period}收益额
        <RowGain row={row} />
      </div>
      <div>
        {period}收益率
        <RowGain row={row} rate />
      </div>
      <div>
        {row.audit ? '已核对成交' : row.source === 'wallet' ? '已结束头寸' : '买入笔数'}
        <strong>{row.count ?? '—'}</strong>
      </div>
      <div>
        {row.audit ? '纯交易收益' : row.source === 'wallet' ? '盈利占比' : '准确率'}
        <strong>
          {row.audit
            ? exactMoney(row.audit.trading)
            : row.accuracy === null
              ? '—'
              : (row.accuracy * 100).toFixed(2) + '%'}
        </strong>
        {row.wins !== undefined && !!row.count && (
          <small>
            {row.wins} / {row.count} 盈利
          </small>
        )}
      </div>
      {row.trend.length > 1 && <Spark values={row.trend} />}
    </div>
  )
}
export type FormProps = {
  t: Target
  rules: Rules
  change: (v: Rules) => void
  start: () => void
  inspect?: () => void
  existing: boolean
  signalVersion?: 'orders-v1'
  orderPreview?: { message?: string; checking: boolean; check: (address: string) => void }
  loginRequired?: boolean
  hosted?: boolean
  locked?: boolean
  adjusting?: boolean
  disabled?: boolean
}
export function Form({
  t,
  rules: r,
  change,
  start,
  inspect,
  existing,
  signalVersion,
  orderPreview,
  loginRequired,
  hosted,
  locked,
  adjusting,
  disabled,
}: FormProps) {
  const ratio = r.mode === 'ratio'
  const field = (
    label: string,
    k: 'value' | 'capital' | 'cap' | 'stop' | 'take' | 'limit',
    suffix = 'USD',
  ) => (
    <label>
      {label}
      <span className="amount">
        <input
          aria-label={label}
          type="number"
          disabled={locked && (k === 'capital' || (k === 'limit' && !adjusting))}
          min={k === 'take' || k === 'stop' ? 0 : 0.01}
          step="0.01"
          max={k === 'take' ? 100000 : suffix === '%' ? 100 : 1000000}
          value={Number.isFinite(r[k]) ? r[k] : ''}
          onChange={(e) => change({ ...r, [k]: e.target.valueAsNumber })}
        />
        {suffix}
      </span>
    </label>
  )
  return (
    <aside className="panel setup">
      <div className="night">
        <Flight />
        <h2>{t.source === 'agent' ? 'Agent ' : ''}模拟跟单</h2>
        <span>仅使用虚拟资金</span>
      </div>
      <div className="setup-body">
        <Identity t={t}>
          {inspect && (
            <button className="link" onClick={inspect}>
              详情 <ArrowUpRight size={16} />
            </button>
          )}
        </Identity>
        {t.source === 'wallet' && !existing && !adjusting && orderPreview && (
          <div className="order-readiness">
            <div className="split">
              <span role="status">
                {orderPreview.checking
                  ? '正在检查订单数据…'
                  : (orderPreview.message ?? '尚未检查订单数据')}
              </span>
              <button
                className="link"
                disabled={orderPreview.checking}
                onClick={() => orderPreview.check(t.address)}
              >
                {orderPreview.message ? '重新检查' : '检查订单'}
              </button>
            </div>
            <small>
              只跟随保存后新发生的已核验订单。缺少订单凭证或盘口时只保存计划，等待期间不会跟单买卖。
            </small>
          </div>
        )}
        {field(hosted ? '账户共用本金' : '模拟本金', 'capital')}
        <div>
          跟单方式
          <div className="segments stretch">
            {(['fixed', 'ratio'] as const).map((mode) => (
              <button
                key={mode}
                aria-pressed={r.mode === mode}
                onClick={() => {
                  if (mode !== r.mode) change({ ...r, mode, value: mode === 'fixed' ? 25 : 10 })
                }}
              >
                {mode === 'ratio' ? '按比例' : '固定金额'}
              </button>
            ))}
          </div>
        </div>
        {field(ratio ? '跟随比例' : '每笔买入', 'value', ratio ? '%' : 'USD')}
        {ratio && field('单笔上限', 'cap')}
        {hosted && (
          <>
            {field('单个市场最大投入 · 全账户', 'limit')}
            <div className="risk-grid">
              {field('止盈', 'take', '%')}
              {field('止损', 'stop', '%')}
            </div>
            <small>
              买一价相对持仓成本触发止盈止损，填 0
              关闭。按可用深度成交，触发止盈也可能亏损。市场上限由所有跟单共用。
            </small>
          </>
        )}
        <div>
          <div className="split">
            同步卖出
            <button
              aria-label="同步卖出"
              role="switch"
              className="toggle"
              aria-checked={r.sync}
              onClick={() => change({ ...r, sync: !r.sync })}
            >
              <span />
            </button>
          </div>
          <small>
            {t.source === 'wallet' && (signalVersion || (!existing && !adjusting))
              ? '仅跟随已核验订单。按模拟账户余额和可用盘口计算成交，不计额外费用。转账、拆分、合并和奖励不触发买卖。'
              : hosted
                ? '只跟随开启后的新交易，按发现时的盘口模拟。比例按原成交金额计算，不计额外费用。'
                : '原策略按公开原单价格模拟，不计额外费用。'}
          </small>
        </div>
        {!valid(r) && <small className="loss">金额范围 0.01 至 1,000,000，比例不超过 100%。</small>}
        <div className="actions">
          <button
            className="primary"
            disabled={disabled || (!existing && !(hosted ? riskValid(r) : valid(r)))}
            onClick={start}
          >
            {adjusting
              ? '保存调整'
              : existing
                ? '管理模拟跟单'
                : t.source === 'agent'
                  ? '开始模拟跟单'
                  : loginRequired
                    ? '登录后设置跟单'
                    : '保存模拟计划'}
          </button>
          <small>
            <ShieldCheck size={15} />
            无需连接钱包，不会真实下单
          </small>
        </div>
      </div>
    </aside>
  )
}
