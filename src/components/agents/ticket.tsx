'use client'
import { useState, useRef, type ReactNode } from 'react'
import { Check, CircleAlert, Code2, LoaderCircle, Minus, Plus, RotateCcw, X } from 'lucide-react'
import type { MarketView } from '@/agents/markets'
import { type Leg, type Side } from '@/agents/protocol'
import { simulate, type SimulationResult } from '@/agents/simulate'
import { curveQuote, UNIT } from '@/eth/pricing'
import { browserClient } from '@/agents/browser'
import { Code, CopyValue, language, pathPrefix, useHydrated } from './common'
import { number, price, compact } from './products'
import { useWallet } from '../wallet'

export type Payment = (
  order?: Leg & { marketId: number; expectedWei: string },
  market?: MarketView,
) => ReactNode
type Props = {
  pay?: Payment
  en: boolean
  market?: MarketView
  side: Side
  qty: string
  buy: boolean
  paper: boolean
  offline: boolean
  setQty: (qty: string) => void
  pick: (s: Side) => void
  direction: (buy: boolean) => void
  mode: (paper: boolean) => void
  history: Leg[]
  record: (orders: Leg[]) => void
}
function mistake(en: boolean, e: unknown) {
  const t = language(en)
  const why = e instanceof Error ? ('code' in e ? e.code : e.message) : ''
  switch (why) {
    case 'INSUFFICIENT_SHARES':
      return t('回放持仓不足，先买入对应份额。', 'Replay position too small. Buy this side first.')

    case 'MARKET_CLOSED':
      return t('市场已截止或即将截止。', 'Market closed or near its deadline.')
    case 'NO_QUOTE':
      return t('该数量暂时无法报价。', 'No quote for this size.')
    default:
      return t('无法核对结果，请刷新后重试。', 'Could not verify. Refresh and retry.')
  }
}

export function Ticket({
  en,
  market,
  side,
  qty,
  buy,
  paper,
  offline,
  setQty,
  pick,
  direction,
  mode,
  history,
  record,
  pay,
}: Props) {
  const t = language(en)
  const { blocked } = useWallet()
  const hydrated = useHydrated()
  const shares = Number(qty)
  const invalid = !Number.isInteger(shares) || shares < 1 || shares > 10000
  const leg: Leg = { action: buy ? 'buy' : 'sell', side, shares }
  const [busy, setBusy] = useState(false)
  const [report, show] = useState<{ key: string; value?: string; error?: string }>()
  const ref = useRef<HTMLDialogElement>(null)
  const order = { ...leg, marketId: market?.marketId }
  const replay = { orders: [...history, leg] }
  const identity = JSON.stringify(paper ? replay : order)
  const output = report?.key === identity ? report : undefined
  const result = output?.value
  let projection: SimulationResult | undefined
  let warning: string | undefined
  let amount: bigint | undefined
  const full = history.length >= 24
  if (invalid) warning = t('请输入 1 到 10,000 的整数。', 'Enter a whole number from 1 to 10,000.')
  else if (paper) {
    if (full) warning = t('已达 24 笔上限，请撤销或重置。', '24-order limit. Undo or reset.')
    else
      try {
        projection = simulate(replay.orders)
        amount = BigInt(projection.trades.at(-1)!.amountWei)
      } catch (error) {
        warning = mistake(en, error)
      }
  } else if (offline)
    warning = pay
      ? t('无法验证链上价格，交易已暂停。', 'Cannot verify prices. Trading is paused.')
      : t('实时数据暂不可用，请改用策略回放。', 'Feed unavailable. Try replay.')
  else if (market && market.status !== 'open')
    warning = pay
      ? blocked
        ? t('本轮已截止，无法继续试算。', 'This round is closed. Quotes are no longer available.')
        : t('本轮已截止，前往持仓页结算。', 'Round closed. Visit Portfolio for settlement.')
      : t('本轮已停止交易，可使用策略回放。', 'Trading closed. Try replay.')
  else if (market) {
    const quote = curveQuote(
      { yesReserve: BigInt(market.reserves.yesWei), noReserve: BigInt(market.reserves.noWei) },
      side === 'YES',
      buy,
      BigInt(shares),
    )
    if (quote) amount = quote
    else warning = mistake(en, Error('NO_QUOTE'))
  }
  const submit = async () => {
    if (busy || warning || !amount) return
    setBusy(true)
    try {
      const client = browserClient()
      if (paper) {
        const response = await client.simulate(replay)
        if (response.mode !== 'simulation' || response.netCostWei !== projection?.netCostWei)
          throw Error('stale')
        record(replay.orders)
        show(undefined)
      } else if (market) {
        const args = { ...leg, marketId: market.marketId }
        const response = await client.quote(args)
        show({ key: identity, value: JSON.stringify(response, null, 2) })
        ref.current?.showModal()
      }
    } catch (e) {
      show({ key: identity, error: mistake(en, e) })
    } finally {
      setBusy(false)
    }
  }
  const pnl = (n?: string | bigint) => (n === undefined ? '—' : compact(n, 9, true) + ' ETH')
  const past = history.length ? simulate(history) : undefined
  return (
    <section className="ax-ticket ax-pane" id="agent-order">
      {pay ? (
        <div className="ax-section-title et-order-title">
          <h2>{blocked ? t('报价试算', 'Quote preview') : t('交易委托', 'Order ticket')}</h2>
          <span className="ax-secondary-label">
            {blocked ? t('仅供浏览', 'Read only') : t('钱包签名', 'Wallet signature')}
          </span>
        </div>
      ) : (
        <div className="ax-switchline">
          <div role="group" aria-label={t('交易模式', 'Trading mode')}>
            {[t('实时报价', 'Live quote'), t('策略回放', 'Replay')].map((name, i) => (
              <button
                key={name}
                onClick={() => {
                  mode(Boolean(i))
                  show(undefined)
                }}
                aria-pressed={paper === Boolean(i)}
                disabled={!hydrated || busy}
              >
                {name}
              </button>
            ))}
          </div>
          <span className="ax-smallcode">
            {paper ? 'POST' : 'GET'} <b>{paper ? '/simulate' : '/quote'}</b>
          </span>
        </div>
      )}
      <fieldset disabled={!hydrated || busy}>
        <legend className="sr-only">{t('订单参数', 'Order parameters')}</legend>
        <div className="ax-selector">
          <div>
            {[t('买入', 'Buy'), t('卖出', 'Sell')].map((name, i) => (
              <button key={name} aria-pressed={buy === !i} onClick={() => direction(!i)}>
                {name}
              </button>
            ))}
          </div>
          <div>
            {(['YES', 'NO'] as const).map((name) => (
              <button
                key={name}
                className={name === 'YES' ? 'ax-yes' : 'ax-no'}
                aria-pressed={side === name}
                onClick={() => pick(name)}
              >
                {name}
              </button>
            ))}
          </div>
        </div>
        <label htmlFor="ax-qty">
          {t('交易份额', 'Shares')}
          <span>
            {paper
              ? t('情景测算 · 不动用钱包', 'Scenario · No transfer')
              : market
                ? '#' + market.marketId + ' · AMM'
                : 'AMM'}
          </span>
        </label>
        <div className="ax-input">
          <button
            aria-label={t('减少 100 份', 'Remove 100')}
            onClick={() => setQty(String(Math.max(1, Math.min(10000, shares - 100))))}
            disabled={shares <= 1}
          >
            <Minus size={16} />
          </button>
          <input
            id="ax-qty"
            type="text"
            inputMode="numeric"
            autoComplete="off"

            placeholder="0"
            value={qty}
            aria-invalid={invalid}
            onChange={(event) => {
              const value = event.target.value
              if (/^\d{0,5}$/.test(value)) setQty(value.replace(/^0+(?=\d)/, ''))
            }}
          />
          <button
            aria-label={t('增加 100 份', 'Add 100')}
            onClick={() => setQty(String(Math.min(10000, shares + 100)))}
            disabled={shares >= 10000}
          >
            <Plus size={16} />
          </button>
        </div>
        <div className="ax-chips">
          {[100, 1000, 2500, 5000].map((n) => (
            <button key={n} aria-pressed={shares === n} onClick={() => setQty(String(n))}>
              {number(n)}
            </button>
          ))}
        </div>
      </fieldset>
      {paper && history.length > 0 && (
        <div className="ax-orders">
          <div>
            <strong>
              <Check size={14} />
              {history.length} / 24
            </strong>
            <span>
              {t('累计成本', 'Net cost')} {price(past!.netCostWei)} ETH
            </span>
            <button
              disabled={busy}
              aria-label={t('撤销最后一笔', 'Undo last order')}
              onClick={() => record(history.slice(0, -1))}
            >
              <RotateCcw size={15} />
            </button>
            <button disabled={busy} onClick={() => record([])}>
              {t('重置', 'Reset')}
            </button>
          </div>
          <details>
            <summary>
              {t('查看回放记录', 'Replay history')} · {past!.yesShares} YES / {past!.noShares} NO
            </summary>
            <ol>
              {past!.trades.map((entry, i) => (
                <li key={i}>
                  {i + 1}. {entry.action} {entry.shares} {entry.side} <b>{price(entry.amountWei)} ETH</b>
                </li>
              ))}
            </ol>
            <div className="ax-row">
              <span>
                YES <b>{pnl(past!.ifYes.pnlWei)}</b>
              </span>
              <span>
                NO <b>{pnl(past!.ifNo.pnlWei)}</b>
              </span>
            </div>
            <CopyValue
              className="ax-secondary"
              en={en}
              text={JSON.stringify({ orders: history })}
              title={t('复制已执行策略', 'Copy executed strategy')}
            />
          </details>
        </div>
      )}
      <dl className="ax-calcs">
        <div>
          <dt>{buy ? t('预计支出', 'Est. cost') : t('预计收回', 'Est. proceeds')}</dt>
          <dd title={amount ? price(amount) + ' ETH' : undefined}>
            {amount ? compact(amount, 9) + ' ETH' : '—'}
          </dd>
        </div>
        {paper ? (
          <>
            <div>
              <dt>{t('加入后 YES 结算盈亏', 'P&L if added · YES')}</dt>
              <dd>{pnl(projection?.ifYes.pnlWei)}</dd>
            </div>
            <div>
              <dt>{t('加入后 NO 结算盈亏', 'P&L if added · NO')}</dt>
              <dd>{pnl(projection?.ifNo.pnlWei)}</dd>
            </div>
          </>
        ) : (
          <div>
            <dt>{buy ? t('命中收益（费前）', 'Win before gas') : t('卖出均价', 'Average sale price')}</dt>
            <dd className={buy ? 'ax-ok' : ''}>
              {amount
                ? buy
                  ? pnl(BigInt(shares) * UNIT - amount)
                  : compact(amount / BigInt(shares), 10) + ' ETH'
                : '—'}
            </dd>
          </div>
        )}
      </dl>
      {(warning || output?.error) && (
        <div className="ax-warn" role="alert">
          <CircleAlert size={15} />
          {warning || output?.error}
        </div>
      )}
      {pay ? (
        pay(
          market && amount && !warning
            ? { ...leg, marketId: market.marketId, expectedWei: String(amount) }
            : undefined,
          market,
        )
      ) : (
        <>
          <div className="ax-actions">
            <button className="ax-primary" onClick={submit} disabled={busy || !!warning || !amount}>
              {busy ? <LoaderCircle size={16} className="ax-spin" /> : <Code2 size={17} />}
              {paper ? t('加入回放', 'Run & append') : t('获取链上报价', 'Get on-chain quote')}
            </button>
            <CopyValue
              className="ax-secondary"
              iconOnly
              en={en}
              text={identity}
              title={t('复制工具参数', 'Copy tool arguments')}
            />
          </div>
          <p className="ax-fine">
            {paper ? (
              t('仅做策略测算，不发送链上交易。', 'Strategy only. No transaction is sent.')
            ) : (
              <>
                {' '}
                {t('仅询价，不签名。', 'Read only. No signing.')}
                {market && amount && !warning && (
                  <a
                    className="ax-go-trade"
                    href={
                      pathPrefix +
                      '/web3/?lang=' +
                      (en ? 'en' : 'zh') +
                      '&market=' +
                      market.marketId +
                      '&side=' +
                      leg.side +
                      '&action=' +
                      leg.action +
                      '&shares=' +
                      shares +
                      '#agent-order'
                    }
                  >
                    {blocked
                      ? t('查看滑点试算', 'Preview slippage')
                      : t('用钱包交易', 'Trade with wallet')}{' '}
                    ↗
                  </a>
                )}
              </>
            )}
          </p>
        </>
      )}
      <dialog ref={ref} className="ax-response" aria-labelledby="ax-response-title">
        <div className="ax-section-title">
          <h2 id="ax-response-title">{t('链上报价快照', 'Quote snapshot')}</h2>
          <button
            className="ax-icon"
            onClick={() => ref.current?.close()}
            aria-label={t('关闭', 'Close')}
          >
            <X size={18} />
          </button>
        </div>
        <p>
          {blocked
            ? t(
                '报价以返回区块为准。试算不需要签名，也不会提交交易。',
                'Prices reflect the returned block. This preview requires no signature and sends no transaction.',
              )
            : t(
                '以返回区块为准。准备交易前重新询价，核对限价和截止时间。',
                'Snapshot only. Request a fresh quote and verify the price limit and expiry before signing.',
              )}
        </p>
        <pre>
          <Code text={result || ''} />
        </pre>
        <CopyValue
          className="ax-primary"
          en={en}
          text={result || ''}
          title={t('复制报价 JSON', 'Copy quote JSON')}
        />
      </dialog>
    </section>
  )
}
