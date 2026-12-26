'use client'
import { useState } from 'react'
import { Check, Wallet, FlaskConical, Info, BriefcaseBusiness } from 'lucide-react'
import { toast } from 'sonner'
import { type Market, type Order, type Side, quote, same, status, LOT, UNIT, fill } from '@domain/model'
import { cash, cn, number, sign } from '@/lib/utils'
import { useX } from './exchange'
import { Button } from './ui/button'
import { Modal, Picker, StateBadge } from './common'
export function Ticket({
  m,
  initial = 0,
  initialSide = 'YES',
  startSell = false,
  selection,
  onOption,
  onDone,
}: {
  m: Market
  initial?: number
  initialSide?: Side
  startSell?: boolean
  selection?: number
  onOption?: (i: number) => void
  onDone?: () => void
}) {
  const { t, label, data, now, execute, busy, hidden } = useX()
  const [mode, trade] = useState<'buy' | 'sell'>(startSell ? 'sell' : 'buy'),
    [side, setSide] = useState<Side>(initialSide)
  const [opt, choose] = useState(initial),
    [raw, write] = useState(''),
    [review, preview] = useState<{ key: string; order: Order } | null>(null)
  const option = m.outcomes[selection ?? opt] ? (selection ?? opt) : 0
  const buy = mode === 'buy',
    price = quote(m, option, now, side)
  const pos = data.positions.find((p) => same(p, data.me.id, m.id, option, side))
  const held = pos?.lots ?? 0
  const valid = (buy ? /^\d{0,10}(\.\d{0,2})?$/ : /^\d{0,10}(\.\d{0,4})?$/).test(raw)
  const qty = valid ? Math.round(Number(raw || 0) * (buy ? UNIT : LOT)) : 0
  const order: Order = { market: m.id, side, option, type: mode, quantity: qty, price }
  const { amount, lots } = price > 0 ? fill(order) : { amount: 0, lots: 0 }
  const payout = lots * 100
  const net = buy ? payout - amount : amount - Math.round(((pos?.cost ?? 0) * lots) / (held || 1))
  const balance = data.me.balance
  const error = !valid
    ? buy
      ? t('请输入正数，最多 2 位小数', 'Use positive amounts with up to 2 decimals')
      : t('请输入正数，最多 4 位小数', 'Use positive shares with up to 4 decimals')
    : data.me.blocked
      ? t('账户已暂停', 'Account suspended')
      : buy && qty > balance
        ? t('可用积分不足', 'Not enough credits')
        : !buy && (!pos || qty > held)
          ? t('可卖份额不足', 'Insufficient shares')
          : raw && lots === 0
            ? t('金额或份额太小', 'Size too small')
            : ''
  const submit = async () => {
    if (!review || busy) return
    const ok = await execute(review.order, review.key)
    if (ok) {
      toast.success(
        (buy ? t('买入成功', 'Bought') : t('卖出成功', 'Sold')) +
          ' · ' +
          number(lots / LOT, 4) +
          ' ' +
          side,
      )
      write('')
      preview(null)
      onDone?.()
    } else preview(null)
  }
  const current = status(m, now)
  const resolved = current === 'settled'
  const switcher =
    m.outcomes.length > 1 ? (
      <Picker
        items={Object.fromEntries(m.outcomes.map((o, i) => [i, label(o.name)]))}
        value={String(option)}
        select={(k) => {
          onOption?.(+k)
          choose(+k)
          write('')
        }}
      />
    ) : null
  if (current !== 'open')
    return (
      <div className="ticket closed-ticket">
        <StateBadge m={m} />
        {resolved ? (
          <>
            <h2>
              {t('结果', 'Result')} ·{' '}
              {m.outcomes.length === 1
                ? m.result === 0
                  ? 'YES'
                  : 'NO'
                : label(m.outcomes[m.result!].name)}
            </h2>
            <p className="muted">
              {t('获胜合约已按每份 1 积分结算。', 'Each winning share paid one credit.')}
            </p>
          </>
        ) : (
          <p>
            {current === 'closed'
              ? t('已到截止时间，等待公布结果。', 'Trading closed. Awaiting outcome.')
              : t('管理员暂时停止了交易。', 'Trading is paused by the administrator.')}
          </p>
        )}
      </div>
    )
  const rows = (
    <div className="ticket-math">
      <div>
        <span>{buy ? t('可获得份额', 'Shares received') : t('卖出份额', 'Shares sold')}</span>
        <b>{number(lots / LOT, 4)}</b>
      </div>
      <div>
        <span>{buy ? t('预计结算金额', 'Payout if correct') : t('卖出所得', 'Proceeds')}</span>
        <b>{cash(buy ? payout : amount)}</b>
      </div>
      <div>
        <span>{buy ? t('潜在净收益', 'Potential profit') : t('预计已实现盈亏', 'Realized P&L')}</span>
        <b className={net >= 0 ? 'up' : 'down'}>
          {sign(net)}
          {cash(net)}
          {buy && amount > 0 && ' (' + sign(net) + number((net / amount) * 100, 1) + '%)'}
        </b>
      </div>
    </div>
  )
  const verb = buy ? t('买入', 'Buy') : t('卖出', 'Sell')
  return (
    <div className="ticket">
      <div className="ticket-tabs">
        <button
          className={buy ? 'active' : ''}
          onClick={() => {
            trade('buy')
            write('')
          }}
        >
          {t('买入', 'Buy')}
        </button>
        <button
          className={!buy ? 'active' : ''}
          onClick={() => {
            trade('sell')
            write('')
          }}
        >
          {t('卖出', 'Sell')}
        </button>
        <span>
          <FlaskConical size={13} />
          {t('模拟交易', 'Demo')}
        </span>
      </div>
      {switcher}
      <div className="ticket-sides">
        {(['YES', 'NO'] as Side[]).map((s) => (
          <button
            key={s}
            className={cn('order', s === 'YES' ? 'positive' : 'negative', side === s && 'selected')}
            aria-pressed={side === s}
            onClick={() => {
              setSide(s)
              write('')
            }}
          >
            {s} <span>{quote(m, option, now, s)}¢</span>
          </button>
        ))}
      </div>
      {pos && !hidden && (
        <div className="held-summary">
          <span>
            <BriefcaseBusiness size={14} />
            {t('持仓', 'Held')} {number(pos.lots / LOT, 4)} {side}
          </span>
          <b className={pos.lots * price >= pos.cost ? 'up' : 'down'}>
            {t('盈亏', 'P&L')} {sign(pos.lots * price - pos.cost)}
            {cash(pos.lots * price - pos.cost)}
          </b>
        </div>
      )}
      <div className="amount-header">
        <label htmlFor={'amount-' + m.id}>
          {buy ? t('交易金额', 'Amount') : t('卖出份额', 'Shares to sell')}
        </label>
        <span>
          <Wallet size={14} />
          {t('可用', 'Available')} {hidden ? '••••' : buy ? cash(balance) : number(held / LOT, 4)}
        </span>
      </div>
      <div className={cn('amount-input', error && 'invalid')}>
        <input
          maxLength={24}
          aria-invalid={!!error}
          id={'amount-' + m.id}
          inputMode="decimal"
          placeholder="0"
          autoComplete="off"
          value={raw}
          onChange={(e) => {
            const v = e.target.value.trim().replace(',', '.')
            write(v === '.' ? '0.' : v)
          }}
        />
        <span>{buy ? t('积分', 'credits') : t('份', 'shares')}</span>
      </div>
      <div className="quick-amount">
        {(buy ? [10, 50, 100, 500] : [10, 25, 50, 75]).map((n) => (
          <button
            key={n}
            onClick={() =>
              write(
                String(
                  buy
                    ? Math.round(((valid ? Number(raw) : 0) + n) * 100) / 100
                    : Math.floor((held * n) / 100) / LOT,
                ),
              )
            }
          >
            {buy ? '+' + n : n + '%'}
          </button>
        ))}
        <button onClick={() => write(String(buy ? Math.floor(balance / 10000) / 100 : held / LOT))}>
          {t('全部', 'Max')}
        </button>
      </div>
      {error && (
        <p role="alert" className="down text-xs">
          {error}
        </p>
      )}
      {rows}
      <Button
        className="confirm-btn w-full"
        disabled={!!error || !qty || busy}
        onClick={() => preview({ key: crypto.randomUUID(), order })}
      >
        {verb} {side}
      </Button>
      <div className="credit-note">
        <Info size={13} />
        {t('100¢ = 1 积分 · 不涉及真实资金', '100¢ = 1 credit · No real money')}
      </div>
      <Modal
        title={t('确认交易', 'Confirm trade')}
        desc={label(m.title)}
        open={!!review}
        close={() => {
          if (!busy) preview(null)
        }}
      >
        <div className="review">
          <div className="row">
            <b className={side === 'YES' ? 'up' : 'down'}>
              {verb} {side} {switcher ? ' · ' + label(m.outcomes[option].name) : ''}
            </b>
            <b>{price}¢</b>
          </div>
          <div className="row">
            <span>{buy ? t('实际支付', 'Total cost') : t('应收积分', 'Sale value')}</span>
            <b>{number(amount / UNIT, 6)}</b>
          </div>
          {rows}
          <p className="helper">
            {t('使用虚拟积分按模拟报价成交。', 'Simulated fill using virtual credits.')}
          </p>
        </div>
        {review && review.order.price !== price && (
          <p className="down">
            {t('报价已变动，请重新下单', 'Price changed. Please re-enter your order.')}
          </p>
        )}
        <Button disabled={busy || !!error || review?.order.price !== price} size="lg" onClick={submit}>
          <Check />
          {t('确认', 'Confirm')} {verb} {side}
        </Button>
      </Modal>
    </div>
  )
}
