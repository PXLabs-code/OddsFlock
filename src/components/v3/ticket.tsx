'use client'
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  CircleHelp,
  ExternalLink,
  Info,
  ShieldCheck,
  WalletCards,
} from 'lucide-react'
import { useState } from 'react'
import { curveQuote, afterTradeBps } from '@/eth/pricing'
import { dollar } from '@/v3/protocol'
import { useSeries } from './series'
import type { V3Market, V3Portfolio, V3Evidence, V3Side, V3Intent } from '@/v3/types'
import { useWallet } from '@/components/wallet'
import { WalletPaused } from '../wallet-paused'
import { language, navigate } from '../agents/common'
import { useQuoteLink } from '../agents/quote-language'
import { cents, px, odds, usd, utc, actionName, state } from './format'
import { Revision } from './observation'
import { reporterDelay } from '@/v3/oracle'
import { useReview } from './review'
import { settlementReady } from '@/v3/settlement'

export type Selection = { market: number; side: V3Side; sell: boolean; qty?: string }
type Props = {
  m: V3Market
  en: boolean
  selection: Selection
  portfolio?: V3Portfolio
  evidence?: V3Evidence
  now: number
  stale: boolean
  refresh: () => void
}
export function GasLink({ en }: { en: boolean }) {
  return (
    <a href="https://chain.base.org/" target="_blank" rel="noreferrer" className="vx-textlink">
      {language(en)('获取测试 ETH', 'Get test ETH')}
      <ArrowUpRight size={14} />
    </a>
  )
}
export function Rules({ en, m, evidence }: { en: boolean; m: V3Market; evidence?: V3Evidence }) {
  const { apiPath } = useSeries()
  const t = language(en)
  return (
    <details className="vx-rules">
      <summary>
        <ShieldCheck size={16} />
        {t('结算规则与数据源', 'Rules & sources')}
        <ChevronDown size={16} />
      </summary>
      <p>
        {t('截止后的首根完整 UTC 分钟线于 ', 'The first full UTC minute candle after close ends at ')}
        {utc(m.candleEndsAt, true)} UTC
        {t(' 收盘。三家交易所的美元收盘价中位数达到 ', '. YES wins if the median USD close is at least ')}
        {usd(m.targetE8)}
        {t(' 则 YES 胜，否则 NO 胜。', '. Otherwise NO wins.')}
      </p>
      <p>
        {t(
          `合约最早在收盘 30 秒后接受证明。现行服务等待 ${reporterDelay / 60} 分钟再签发。三个来源必须齐全，最高与最低价差不得超过最低价的 1%。仅有一名测试报告者。`,
          `The contract accepts proof after 30 seconds. The single test reporter now waits ${reporterDelay / 60} minutes after the candle closes. All three prices are required, at most 1% apart relative to the low.`,
        )}
      </p>
      <p>
        {t(
          '胜方每份 1 pxUSDC，负方为 0。截止 24 小时内无上链价格凭证，任何人可作废市场，双方各兑付 0.5 pxUSDC／份。',
          'Winners receive 1 pxUSDC per share. Losing shares pay 0. Without a locked price within 24 hours, anyone may void the market. Both sides then pay 0.5 per share.',
        )}
      </p>
      {evidence?.sources.map((s) => (
        <a key={s.name} href={s.url} target="_blank" rel="noreferrer">
          {s.name}
          <span>
            {s.priceE8 && usd(s.priceE8)} <ExternalLink size={13} />
          </span>
        </a>
      ))}
      <a href={apiPath + 'oracle/?marketId=' + m.marketId} target="_blank" rel="noreferrer">
        {t('价格凭证', 'Oracle evidence')} · JSON <ExternalLink size={13} />
      </a>
    </details>
  )
}
export function TicketPanel({ m, en, selection, portfolio, evidence, now, stale, refresh }: Props) {
  const { net, query, slug } = useSeries()
  const t = language(en)
  const [buy, change] = useState(!selection.sell)
  const [side, choose] = useState<V3Side>(selection.side)
  const [size, edit] = useState(selection.qty ?? '100')
  const { session, wallet, show, ready, stage, blocked } = useWallet()
  const active =
    session &&
    session.chainId === net.chainId &&
    wallet &&
    portfolio &&
    portfolio.from.toLowerCase() === session.address.toLowerCase()
  const { start, dialog } = useReview(en, m, now, refresh, evidence, stale)
  const position = portfolio?.positions.find((p) => p.marketId === m.marketId)
  const available = side === 'YES' ? position?.yes : position?.no
  const qty = /^[1-9]\d{0,4}$/.test(size) && Number(size) <= 10000 ? BigInt(size) : 0n
  const yes = side === 'YES',
    reserves = { yesReserve: BigInt(m.yesReserveMicro), noReserve: BigInt(m.noReserveMicro) }
  const quote = curveQuote(reserves, yes, buy, qty, dollar)
  const after = quote && Number(afterTradeBps(reserves, yes, buy, qty, quote, dollar))
  const open = m.status === 'open' && m.closesAt > now + 5
  const changed = size !== '100' || side !== selection.side || buy === selection.sell
  useQuoteLink(
    blocked && open && (changed || selection.qty)
      ? { series: slug, market: m.marketId, side, buy, qty: size }
      : undefined,
    blocked && open && selection.qty ? 'order' : undefined,
  )
  const needGas = active && portfolio?.gasBalanceWei === '0'
  const held = !!position && (BigInt(position.yes) > 0n || BigInt(position.no) > 0n)
  const payout =
    m.result === 'VOID' && position
      ? ((BigInt(position.yes) + BigInt(position.no)) * dollar) / 2n
      : BigInt((m.result === 'YES' ? position?.yes : position?.no) || 0) * dollar
  const review = (intent: V3Intent) => void start(intent)
  const insufficient =
    active && quote && (buy ? quote > BigInt(portfolio.balanceMicro) : qty > BigInt(available || 0))
  const warning = stale
    ? t('需要刷新区块。', 'Refresh the block.')
    : open && !qty
      ? t('请输入 1 到 10,000 的整数。', 'Enter 1–10,000 whole shares.')
      : open && !quote
        ? t('请减少份额。', 'Reduce the order.')
        : needGas
          ? t('需要测试 ETH 支付 Gas。', 'Test ETH needed for gas.')
          : open && insufficient
            ? buy
              ? t('测试 pxUSDC 不足。', 'Insufficient test pxUSDC.')
              : t('可卖份额不足。', 'Insufficient shares.')
            : ''
  const trade = () => {
    if (!session || !portfolio || !active || !quote || !open || warning) return
    review({
      from: session.address,
      action: buy ? 'buy' : 'sell',
      marketId: m.marketId,
      side,
      shares: Number(qty),
      expectedNonce: portfolio.nonce,
      expectedMicro: String(quote),
      limitMicro: String(quote),
    })
  }
  const settle = () => {
    if (!active || !session || !settlementReady(m, evidence) || warning) return
    if (evidence.state === 'voidable')
      review({ from: session.address, action: 'voidMarket', marketId: m.marketId })
    else if (evidence.proof && (evidence.state === 'ready' || evidence.state === 'shared'))
      review({ from: session.address, action: 'settle', marketId: m.marketId, proof: evidence.proof })
  }
  const eligible = settlementReady(m, evidence)
  const login = blocked ? (
    <WalletPaused en={en} />
  ) : (
    <button
      className="vx-primary"
      type="button"
      onClick={() => show(84538453, !!session)}
      disabled={!ready || !!stage}
    >
      <WalletCards size={17} />
      {session ? t('重新连接钱包', 'Reconnect wallet') : t('钱包登录', 'Connect wallet')}
    </button>
  )
  return (
    <section id="order" aria-labelledby="vx-order-label" className="vx-card vx-order">
      <div className="vx-order-body">
        <div className="vx-between">
          <h2 id="vx-order-label">
            {open
              ? blocked
                ? t('报价试算', 'Quote preview')
                : t('交易', 'Trade')
              : t('市场结算', 'Settlement')}
          </h2>
          <span className="vx-asset">
            <i />
            pxUSDC · {t('测试币', 'Test')}
          </span>
        </div>
        {open ? (
          <>
            <div className="vx-segments vx-mode" role="group" aria-label={t('交易方向', 'Order type')}>
              {[true, false].map((b) => (
                <button key={String(b)} aria-pressed={buy === b} onClick={() => change(b)}>
                  {actionName(b ? 'buy' : 'sell', en)}
                </button>
              ))}
            </div>
            <div className="vx-sides">
              {(['YES', 'NO'] as const).map((s) => (
                <button key={s} data-side={s} aria-pressed={side === s} onClick={() => choose(s)}>
                  <span>{s}</span>
                  {cents(s === 'YES' ? m.yesBps : m.noBps)}
                </button>
              ))}
            </div>
            <div className="vx-between vx-qtylabel">
              <label htmlFor="vx-shares">{t('份额', 'Shares')}</label>
              {!blocked && (
                <span>
                  {buy ? t('可用', 'Available') : t('可卖', 'Owned')}{' '}
                  {buy ? (active ? px(portfolio.balanceMicro) : '—') + ' pxUSDC' : (available ?? '—')}
                </span>
              )}
            </div>
            <div className="vx-input">
              <input
                id="vx-shares"
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                value={size}
                aria-invalid={!qty}
                onChange={(e) => edit(e.target.value)}
              />
              <span>{t('份', 'shares')}</span>
            </div>
            <div className="vx-presets">
              {[10, 50, 100, 500].map((s) => (
                <button key={s} aria-pressed={String(s) === size} onClick={() => edit(String(s))}>
                  {s}
                </button>
              ))}
              {!buy && available && (
                <button
                  disabled={available === '0'}
                  onClick={() => edit(String(Math.min(10000, Number(available))))}
                >
                  {BigInt(available) > 10000n ? t('单笔上限', 'Limit') : t('全部', 'Max')}
                </button>
              )}
            </div>
            <dl className="vx-facts vx-summary">
              <div>
                <dt>{buy ? t('预计支付', 'Est. cost') : t('预计收回', 'Est. proceeds')}</dt>
                <dd>{quote ? px(quote) + ' pxUSDC' : '—'}</dd>
              </div>
              <div>
                <dt>{t('成交后 YES 概率', 'YES after trade')}</dt>
                <dd>{after ? odds(after) : '—'}</dd>
              </div>
              {buy ? (
                <>
                  <div>
                    <dt>{t('预测正确时兑付', 'Payout if correct')}</dt>
                    <dd>{qty ? px(qty * dollar) + ' pxUSDC' : '—'}</dd>
                  </div>
                  <div>
                    <dt>{t('潜在收益（未扣 Gas）', 'Profit before gas')}</dt>
                    <dd className="vx-win">{quote ? '+' + px(qty * dollar - quote) + ' pxUSDC' : '—'}</dd>
                  </div>
                </>
              ) : blocked ? null : (
                <div>
                  <dt>{t('卖出后剩余', 'Remaining')}</dt>
                  <dd>
                    {available && qty && BigInt(available) >= qty ? String(BigInt(available) - qty) : '—'}{' '}
                    {side}
                  </dd>
                </div>
              )}
            </dl>
          </>
        ) : (
          <div className="vx-resolution">
            <h3>
              {m.asset} ≥ {usd(m.targetE8)}
            </h3>
            <dl className="vx-facts">
              <div>
                <dt>{t('状态', 'Status')}</dt>
                <dd>{state(m, en)}</dd>
              </div>
              <div>
                <dt>{t('观测收盘', 'Candle ends')}</dt>
                <dd>{utc(m.candleEndsAt)} UTC</dd>
              </div>
              <div>
                <dt>{t('中位价', 'Median price')}</dt>
                <dd>{m.observedAt ? usd(m.priceE8) : evidence?.priceE8 ? usd(evidence.priceE8) : '—'}</dd>
              </div>
              {held && (
                <>
                  <div>
                    <dt>{t('我的份额', 'My shares')}</dt>
                    <dd>
                      {position?.yes} YES · {position?.no} NO
                    </dd>
                  </div>
                  {m.result && (
                    <div>
                      <dt>{position?.claimed ? t('已兑付', 'Claimed') : t('待兑付', 'Payout')}</dt>
                      <dd>{px(payout)} pxUSDC</dd>
                    </div>
                  )}
                </>
              )}
            </dl>
            {m.status === 'resolved' && (
              <Revision key={m.marketId} id={m.marketId} digest={m.proofHash} en={en} />
            )}
            {m.status !== 'resolved' && m.status !== 'void' && (
              <p>
                {eligible
                  ? evidence.state === 'voidable'
                    ? t('凭证已超时，可将每份兑付设为 0.5。', 'Proof expired. Void at 0.5 per share.')
                    : t('价格已核对，任何钱包都能提交结算。', 'Price verified. Any wallet can settle.')
                  : t(
                      '等待市场关闭和完整凭证。缺失或价差过大时暂停结算。',
                      'Waiting for close and valid prices. Missing or divergent sources halt settlement.',
                    )}
              </p>
            )}
            {position?.claimed && (
              <p className="vx-win">
                <Check size={16} /> {t('已领取结算款', 'Payout claimed')}
              </p>
            )}
          </div>
        )}
        {warning && (
          <p role="status" className="vx-warning">
            <Info size={15} />
            {warning}
          </p>
        )}
        {active && portfolio && !portfolio.faucetClaimed && (
          <button
            type="button"
            className="vx-faucet"
            disabled={stale || !!needGas}
            onClick={() => review({ from: session.address, action: 'faucet' })}
          >
            {t('领取 10,000 测试 pxUSDC', 'Get 10,000 test pxUSDC')}
            <ArrowUpRight size={15} />
          </button>
        )}
        {!active ? (
          session && wallet && session.chainId === 84538453 ? (
            <button onClick={refresh} className="vx-primary">
              {t('刷新钱包余额', 'Refresh wallet')}
            </button>
          ) : (
            login
          )
        ) : open ? (
          <button className="vx-primary" disabled={!!warning} onClick={trade}>
            {t('核对', 'Review')} {actionName(buy ? 'buy' : 'sell', en)} {side}
          </button>
        ) : m.result ? (
          held && !position?.claimed ? (
            <button
              className="vx-primary"
              disabled={!!warning}
              onClick={() => review({ from: session.address, action: 'claim', marketId: m.marketId })}
            >
              {payout ? actionName('claim', en) : t('确认零兑付', 'Confirm zero payout')}
            </button>
          ) : (
            <a className="vx-primary" href={navigate(en) + 'positions/' + query}>
              {t('查看我的持仓', 'View portfolio')}
            </a>
          )
        ) : eligible ? (
          <button className="vx-primary" disabled={!!warning} onClick={settle}>
            {actionName(evidence.state === 'voidable' ? 'voidMarket' : 'settle', en)}
          </button>
        ) : (
          <button className="ax-secondary" onClick={refresh}>
            {t('更新结算状态', 'Refresh settlement')}
          </button>
        )}
        {!blocked && ready && open && m.closesAt - now > 60 && (
          <a
            className="vx-textlink vx-forecast-link"
            href={navigate(en) + 'agents/?publish=1&series=' + slug + '&market=' + m.marketId}
          >
            {t('签名发布概率预测', 'Publish a signed forecast')} <ArrowUpRight size={14} />
          </a>
        )}
        <div className="vx-caption vx-disclaimer">
          <CircleHelp size={13} />
          {blocked
            ? t('仅供模拟估算 · 测试币无现金价值', 'Estimates only · Test tokens have no cash value')
            : t('无现金价值 · 另付测试 Gas', 'No cash value · gas extra')}
          {!blocked && !!session && <GasLink en={en} />}
        </div>
      </div>
      <Rules m={m} en={en} evidence={evidence} />
      {dialog}
    </section>
  )
}
