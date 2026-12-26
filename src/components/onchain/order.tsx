'use client'
import { useEffect, useState } from 'react'
import { ArrowDownUp, BadgeCheck, ChevronRight, Gauge, LoaderCircle, Timer } from 'lucide-react'
import { Button } from '../ui/button'
import { useX } from '../exchange'
import { Modal } from '../common'
import { priceLimit, quote, type Market, type Order, type Request } from '@/web3/chain'
import { networks } from '@/web3/networks'
import { avgCents, afterTradeBps, curveQuote } from '@/web3/pricing'
import {
  question,
  amountDue,
  actionName,
  count,
  Details,
  Explorer,
  pct,
  px,
  SignIn,
  State,
  topic,
  useDesk,
} from './shared'

export function Ticket({
  market: m,
  initial,
}: {
  market: Market
  initial: { sell: boolean; yes: boolean; shares?: string }
}) {
  const { t, hidden } = useX()
  const { net, address, stale, now, snapshot, session, review, readyToSign, busy } = useDesk()
  const [yes, side] = useState(initial.yes)
  const [sell, mode] = useState(initial.sell)
  const [quantity, edit] = useState(initial.shares ?? '100')
  const [slip, setSlip] = useState('50')
  const [response, setResponse] = useState<{ key: string; amount?: bigint; failed?: boolean }>()
  const [retry, bump] = useState(0)
  const a = snapshot?.account,
    p = m.position
  const held = (yes ? p?.yes : p?.no) ?? 0n
  const qty = /^[1-9]\d{0,4}$/.test(quantity) && Number(quantity) <= 10000 ? BigInt(quantity) : 0n
  const open = !m.paused && !m.result && m.closesAt > now
  const local = qty && open ? curveQuote(m, yes, !sell, qty) : undefined
  const block = snapshot?.height
  const key = [net, address, m.id, yes, sell, qty, m.yesReserve, m.noReserve, a?.nonce, retry].join('|')
  useEffect(() => {
    if (!open || !qty || !address || stale || block === undefined) return
    let active = true
    const timer = setTimeout(() => {
      quote(net, address, m.id, yes, !sell, qty, block)
        .then((amount) => {
          if (active) setResponse({ key, amount })
        })
        .catch(() => {
          if (active) setResponse({ key, failed: true })
        })
    }, 220)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [key, open, qty, address, m.id, yes, sell, net, stale, block])
  const mismatch = response?.key === key && response.amount !== undefined && response.amount !== local
  const amount = response?.key === key && !mismatch ? response.amount : undefined
  const after = amount && qty ? afterTradeBps(m, yes, !sell, qty, amount) : undefined
  const failed = response?.key === key && response.failed
  const request: Order | undefined =
    amount && a
      ? {
          type: sell ? 'sell' : 'buy',
          market: m.id,
          yes,
          shares: qty,
          expected: amount,
          slippage: BigInt(slip),
          nonce: a.nonce,
          deadline: now + 120n < m.closesAt ? now + 120n : m.closesAt - 1n,
        }
      : undefined
  const limit = priceLimitSafe(amount, BigInt(slip), sell)
  const invalid = stale
    ? t('等待链上数据恢复。', 'Waiting for a fresh snapshot.')
    : !qty
      ? t('请输入 1 到 10,000 的整数份额。', 'Enter 1 to 10,000 whole shares.')
      : mismatch
        ? t(
            '合约报价和储备计算不一致，已阻止下单。',
            'The quote differs from the pool calculation. Trading blocked.',
          )
        : failed
          ? t('无法获得有效报价，请调整份额。', 'No executable quote. Adjust the quantity.')
          : !a?.funded
            ? ''
            : sell && qty > held
              ? t('可卖份额不足', 'Not enough shares')
              : !sell && limit !== undefined && limit > a.balance
                ? t('余额不足以覆盖最高成本', 'Balance below maximum cost')
                : ''
  const value = (n?: bigint) => (n === undefined ? '—' : px(n) + ' PX')
  const price = amount && qty ? px(avgCents(amount, qty)) + '¢' : '—'
  const txt = sell ? t('卖出', 'Sell') : t('买入', 'Buy')
  return (
    <section
      className="panel chain-ticket ticket"
      id="chain-ticket"
      aria-label={t('链上订单', 'On-chain order')}
    >
      <div className="ticket-title">
        <span>#{String(m.id)}</span>
        <strong>{question(m, t)}</strong>
      </div>
      {open ? (
        <>
          <div className="ticket-tabs">
            <button className={!sell ? 'active' : ''} aria-pressed={!sell} onClick={() => mode(false)}>
              {t('买入', 'Buy')}
            </button>
            <button className={sell ? 'active' : ''} aria-pressed={sell} onClick={() => mode(true)}>
              {t('卖出', 'Sell')}
            </button>
            <span>
              <ArrowDownUp size={14} /> AMM
            </span>
          </div>
          <div className="w3-sides">
            {[true, false].map((v) => (
              <button
                key={String(v)}
                className={v ? 'yes' : 'no'}
                aria-pressed={yes === v}
                onClick={() => side(v)}
              >
                {v ? 'YES' : 'NO'} <b>{pct(v ? m.yesBps : 10000n - m.yesBps)}</b>
              </button>
            ))}
          </div>
          <div className="amount-header">
            <label htmlFor="chain-shares">{t('交易份额', 'Shares')}</label>
            <span>
              {sell ? t('可卖', 'Available') : t('可用', 'Available')}{' '}
              {a ? (hidden ? '••••' : sell ? count(held) : value(a.balance)) : '—'}
            </span>
          </div>
          <div className="amount-input">
            <input
              id="chain-shares"
              inputMode="numeric"
              type="text"
              autoComplete="off"
              placeholder="0"
              value={quantity}
              onChange={(e) => {
                if (/^\d{0,5}$/.test(e.target.value)) edit(e.target.value.replace(/^0+(?=\d)/, ''))
              }}
            />
            <span>{t('份', 'shares')}</span>
          </div>
          <div className="quick-amount">
            {(sell && held > 0n
              ? held > 10000n
                ? [100, 1000, 5000, 10000]
                : [25, 50, 75, 100]
              : [10, 50, 100, 500]
            ).map((n) => (
              <button
                key={n}
                onClick={() => {
                  const v = sell && held > 0n && held <= 10000n ? (held * BigInt(n)) / 100n : BigInt(n)
                  edit(String(v > 10000n ? 10000n : v === 0n ? 1n : v))
                }}
              >
                {n.toLocaleString('en-US')}
                {sell && held > 0n && held <= 10000n ? '%' : ''}
              </button>
            ))}
          </div>
          <div className="w3-slip">
            <label htmlFor="chain-slippage">{t('滑点上限', 'Max slippage')}</label>
            <select id="chain-slippage" value={slip} onChange={(e) => setSlip(e.target.value)}>
              <option value="0">0%</option>
              <option value="50">0.5%</option>
              <option value="100">1%</option>
              <option value="200">2%</option>
            </select>
          </div>
          <Details
            rows={[
              [t('预计均价', 'Avg. price'), price],
              [
                t('成交后 YES 概率', 'YES after trade'),
                after !== undefined ? (
                  <span className="chain-impact">
                    {pct(m.yesBps)} <span aria-hidden="true">→</span> {pct(after)}
                  </span>
                ) : (
                  '—'
                ),
              ],
              [sell ? t('预计收回', 'Proceeds') : t('预计支付', 'Expected cost'), value(amount)],
              [sell ? t('最低收回', 'Minimum proceeds') : t('最高支付', 'Maximum cost'), value(limit)],
              ...(!sell
                ? ([
                    [t('命中结算', 'Payout if correct'), value(qty ? qty * 100n : undefined)],
                    [
                      t('潜在净收益', 'Potential profit'),
                      <span className="w3-profit" key="gain">
                        {amount !== undefined && qty ? '+' + value(qty * 100n - amount) : '—'}
                      </span>,
                    ],
                  ] as Array<[string, React.ReactNode]>)
                : []),
            ]}
          />
          {invalid && (
            <div role="alert" className="wallet-error">
              {invalid}{' '}
              {(failed || mismatch) && (
                <button className="underline" onClick={() => bump((n) => n + 1)}>
                  {t('重新报价', 'Retry quote')}
                </button>
              )}
            </div>
          )}
          {!readyToSign ? (
            <SignIn />
          ) : !a?.funded ? (
            <Button
              className="w3-main"
              disabled={busy || stale || !a}
              onClick={() => review({ type: 'faucet' })}
            >
              {actionName('faucet', t)}
            </Button>
          ) : (
            <button
              className={'chain-submit ' + (yes ? 'yes' : 'no')}
              disabled={!request || !!invalid || busy || request.deadline <= now}
              onClick={() => request && review(request)}
            >
              {!amount && !invalid ? <LoaderCircle className="animate-spin" size={18} /> : null}
              {txt} {yes ? 'YES' : 'NO'}
              <ChevronRight size={17} />
            </button>
          )}
          <p className="helper">
            {sell
              ? t(
                  '卖出后不再享有该部分份额的结算收益。',
                  'Sold shares are no longer eligible for payout.',
                )
              : t(
                  '每份命中结算 1 PX，未命中为 0 PX。手续费另用测试币支付。',
                  'Each correct share pays 1 PX, otherwise 0 PX. Test gas is separate.',
                )}
          </p>
        </>
      ) : (
        <Closed market={m} />
      )}
      {m.kind === 0n &&
        session?.address === snapshot?.owner &&
        readyToSign &&
        !m.result &&
        now < m.closesAt && (
          <Button
            variant="outline"
            disabled={busy || stale}
            onClick={() => review({ type: 'setPaused', market: m.id, flag: !m.paused })}
          >
            {m.paused ? t('恢复交易', 'Resume trading') : t('暂停交易', 'Pause trading')}
          </Button>
        )}
    </section>
  )
}
function priceLimitSafe(n: bigint | undefined, slippage: bigint, sell: boolean) {
  return n ? priceLimit({ expected: n, slippage, type: sell ? 'sell' : 'buy' }) : undefined
}
export function Closed({ market: m }: { market: Market }) {
  const { t, hidden } = useX()
  const { now, readyToSign, snapshot, session, review, busy, stale } = useDesk()
  const p = m.position
  const waiting = now < m.closesAt
  const canVoid = now >= m.closesAt + 86400n
  const blocked = busy || stale
  return (
    <>
      <div className="row">
        <State market={m} />
        <Timer size={18} className="muted" />
      </div>
      {p && p.yes + p.no > 0n && (
        <Details
          rows={[
            ['YES / NO', hidden ? '••••' : count(p.yes) + ' / ' + count(p.no)],
            m.result === 0n
              ? [t('结算', 'Payout'), t('待结算', 'Pending')]
              : [
                  p.claimed ? t('已领取', 'Claimed') : t('可领取', 'Claimable'),
                  hidden ? '••••' : px(p.claimed ? p.payout : amountDue(m)) + ' PX',
                ],
          ]}
        />
      )}
      {m.result !== 0n ? (
        <>
          {p && p.yes + p.no > 0n && !p.claimed ? (
            readyToSign ? (
              <Button disabled={blocked} onClick={() => review({ type: 'claim', market: m.id })}>
                {actionName('claim', t)}
              </Button>
            ) : (
              <SignIn />
            )
          ) : (
            <p className="helper">
              {p?.claimed
                ? t('已完成结算。', 'Payout complete.')
                : t('本轮已结束。', 'This market has resolved.')}
            </p>
          )}
        </>
      ) : waiting ? (
        <p className="helper">{t('管理员已暂停此市场。', 'The owner paused this market.')}</p>
      ) : !readyToSign ? (
        <SignIn />
      ) : m.kind ? (
        <Button disabled={blocked} onClick={() => review({ type: 'settleRound', market: m.id })}>
          {actionName('settleRound', t)}
        </Button>
      ) : canVoid ? (
        <Button disabled={blocked} onClick={() => review({ type: 'voidMarket', market: m.id })}>
          {t('作废并按每份 0.50 PX 结算', 'Void at 0.50 PX per share')}
        </Button>
      ) : snapshot?.owner === session?.address ? (
        <div className="w3-sides">
          {[true, false].map((flag) => (
            <button
              className={flag ? 'yes' : 'no'}
              key={String(flag)}
              disabled={blocked}
              onClick={() => review({ type: 'resolve', market: m.id, flag })}
            >
              {t('公布', 'Resolve')} {flag ? 'YES' : 'NO'}
            </button>
          ))}
        </div>
      ) : (
        <p className="helper">
          {t(
            '等待部署者在截止后 24 小时内公布结果，超时任何地址均可作废。',
            'The deployer has 24 hours to resolve. Anyone can void after that.',
          )}
        </p>
      )}
    </>
  )
}

export function Review({
  action,
  stage,
  error,
  submit,
  close,
}: {
  action: Request
  stage: string
  error: string
  submit: () => void
  close: () => void
}) {
  const { t, lang } = useX()
  const { address, net, session, snapshot, now, stale } = useDesk()
  const m = 'market' in action ? snapshot?.markets.find((v) => v.id === action.market) : null
  const trade = action.type === 'buy' || action.type === 'sell' ? action : undefined
  const outOfDate =
    ('market' in action && !m) ||
    (!!trade &&
      (trade.deadline <= now ||
        snapshot?.account?.nonce !== trade.nonce ||
        !m ||
        !!m.result ||
        m.paused)) ||
    (action.type === 'openRound' && !snapshot?.available.includes(action.kind)) ||
    (action.type === 'createMarket' && action.end <= now) ||
    (action.type === 'faucet' && !!snapshot?.account?.funded) ||
    (action.type === 'claim' && !!m?.position?.claimed) ||
    ((action.type === 'resolve' || action.type === 'voidMarket' || action.type === 'settleRound') &&
      !!m?.result) ||
    (action.type === 'setPaused' &&
      (action.flag === m?.paused || !!m?.result || (!!m && m.closesAt <= now)))
  const label = actionName(action.type, t)
  const rows: Array<[string, React.ReactNode]> = [
    [t('网络', 'Network'), networks[net].name + ' · ' + net],
    ...(session
      ? ([[t('签名地址', 'Signer'), <Explorer key="signer" value={session.address} />]] as Array<
          [string, React.ReactNode]
        >)
      : []),
    ...(address && action.type !== 'deploy'
      ? ([[t('合约', 'Contract'), <Explorer key="target" value={address} />]] as Array<
          [string, React.ReactNode]
        >)
      : []),
  ]
  if (trade) {
    const buy = trade.type === 'buy'
    rows.push(
      [
        t('方向与份额', 'Side and shares'),
        label + ' ' + count(trade.shares) + (trade.yes ? ' YES' : ' NO'),
      ],
      [buy ? t('预计支付', 'Expected cost') : t('预计收回', 'Proceeds'), px(trade.expected) + ' PX'],
      [
        buy ? t('最高支付', 'Maximum cost') : t('最低收回', 'Minimum proceeds'),
        px(priceLimit(trade)) + ' PX',
      ],
      [t('滑点上限', 'Max slippage'), pct(trade.slippage)],
      [t('订单失效时间', 'Valid until'), new Date(Number(trade.deadline) * 1000).toLocaleTimeString()],
    )
  }
  if (action.type === 'resolve')
    rows.push([t('不可更改的结果', 'Final outcome'), action.flag ? 'YES' : 'NO'])
  if (action.type === 'setPaused')
    rows.push([t('新状态', 'New status'), action.flag ? t('已暂停', 'Paused') : t('交易中', 'Open')])
  if (action.type === 'createMarket')
    rows.push(
      [t('初始概率', 'Opening price'), pct(action.bps)],
      [
        t('截止时间', 'Deadline'),
        new Date(Number(action.end) * 1000).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US'),
      ],
    )
  if (action.type === 'settleRound' && m)
    rows.push([t('链上结果', 'Outcome'), m.progress >= m.target ? 'YES' : 'NO'])
  if (action.type === 'claim' && m) rows.push([t('领取金额', 'Payout'), px(amountDue(m)) + ' PX'])
  if (action.type === 'voidMarket') rows.push([t('每份结算', 'Payout per share'), '0.50 PX'])
  if (action.type === 'openRound') rows.push([t('轮次', 'Round'), topic(action.kind, t)])
  return (
    <Modal title={t('确认', 'Review') + ' · ' + label} open close={close}>
      <div className="chain-review">
        {m && (
          <b>
            #{String(m.id)} · {question(m, t)}
          </b>
        )}
        {action.type === 'createMarket' && (
          <>
            <b>{action.title}</b>
            <p>{action.rules}</p>
          </>
        )}
        {action.type === 'deploy' && (
          <p>
            {t(
              '部署一份独立合约。签名地址将成为自定义市场的管理员，公共轮次仍按合约规则结算。',
              'Deploy an independent contract. Your wallet controls custom markets only. Public rounds follow on-chain rules.',
            )}
          </p>
        )}
        <Details rows={rows} />
        <div className="wallet-safety">
          <Gauge size={16} />
          {t(
            '本次操作写入公开测试网。钱包会显示预计手续费，交易不转入原生资产，也不申请代币授权。',
            'Public testnet transaction. Check gas in your wallet. No native value transfer or token approval.',
          )}
        </div>
        {outOfDate && !stage && (
          <div className="wallet-error" role="alert">
            {t(
              '市场或订单状态已变化，请关闭并重新核对。',
              'The market or order has changed. Close and review again.',
            )}
          </div>
        )}
        {error && (
          <div className="wallet-error" role="alert">
            {error}
          </div>
        )}
        <Button
          disabled={!!stage || outOfDate || (stale && action.type !== 'deploy')}
          size="lg"
          className="w3-main"
          onClick={submit}
        >
          {stage ? (
            <>
              <LoaderCircle className="animate-spin" />
              {stage}
            </>
          ) : (
            <>
              <BadgeCheck />
              {t('在钱包中确认', 'Confirm in wallet')}
            </>
          )}
        </Button>
      </div>
    </Modal>
  )
}
