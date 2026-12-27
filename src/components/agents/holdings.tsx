'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { isHash, type Address, type Hash } from 'viem'
import {
  ArrowUpRight,
  ArrowLeftRight,
  CircleAlert,
  ExternalLink,
  Files,
  History,
  LoaderCircle,
  RefreshCw,
  ShieldCheck,
  Wallet,
  WalletCards,
} from 'lucide-react'
import { useWallet } from '@/components/wallet'
import { WalletPaused } from '../wallet-paused'
import { short } from '@/web3/client'
import { vibenet } from '@/eth/deployment'
import { type RequestOrder, type RecordItem, limitFor, dismiss, journal, reconcile } from '@/eth/checkout'
import { type MarketFeed, type MarketView } from '@/agents/markets'
import { UNIT } from '@/eth/pricing'
import { browserClient } from '@/agents/browser'
import { CopyValue, language, navigate } from './common'
import { compact, Glyph, price, products } from './products'
import { AccountLine, OrderButton, problem, receiptLink, terminalLink, useOrders, verb } from './orders'
import type { Payment } from './ticket'

const api = () => browserClient()
type Positions = Awaited<ReturnType<ReturnType<typeof api>['portfolio']>>
type Position = Positions['positions'][number]
type Snapshot = { account: Positions; markets: MarketView[]; key: string }
function useHoldings(id?: number) {
  const { session, blocked } = useWallet()
  const from = !blocked && session?.chainId === vibenet.chain ? session.address : undefined
  const key = from + '-' + id
  const [data, save] = useState<Snapshot>()
  const [error, fail] = useState('')
  const [busy, waiting] = useState(false)
  const seq = useRef(0)
  const invalidate = useCallback(() => {
    seq.current += 1
  }, [])
  const refresh = useCallback(async () => {
    if (!from) return
    const n = ++seq.current
    waiting(true)
    try {
      const client = api()
      const opts = id ? { marketId: id } : {}
      for (let i = 0; i < 2; i++) {
        const [account, feed] = await Promise.all([
          client.portfolio({ from, ...opts }),
          client.markets(opts),
        ])
        if (n !== seq.current) return
        const aligned =
          account.block.height !== feed.block.height || account.block.hash === feed.block.hash
        if (
          !aligned ||
          feed.markets.length !== account.positions.length ||
          !feed.markets.every((m) => {
            const p = account.positions.find((p) => p.marketId === m.marketId)
            if (!p) return false
            const held = BigInt(p.yesShares) + BigInt(p.noShares) > 0n
            if (p.claimable !== (!!m.result && held && !p.claimed)) return false
            return (
              !p.claimed ||
              (!!m.result &&
                BigInt(p.payoutWei) === BigInt(m.result === 'YES' ? p.yesShares : p.noShares) * UNIT)
            )
          })
        )
          continue
        save({ account, markets: feed.markets, key })
        fail('')
        return
      }
      throw Error('Snapshot changed')
    } catch {
      if (n === seq.current) fail(key)
    } finally {
      if (n === seq.current) waiting(false)
    }
  }, [key, id, from])
  useEffect(() => {
    let active = true
    const run = () => {
      if (active && document.visibilityState !== 'hidden') void refresh()
    }
    queueMicrotask(run)
    const timer = setInterval(run, 30000)
    window.addEventListener('px-eth-settled', run)
    document.addEventListener('visibilitychange', run)
    window.addEventListener('online', run)
    return () => {
      active = false
      invalidate()
      clearInterval(timer)
      window.removeEventListener('px-eth-settled', run)
      document.removeEventListener('visibilitychange', run)
      window.removeEventListener('online', run)
    }
  }, [refresh, invalidate])
  const snapshot = from && data?.key === key && error !== key ? data : undefined
  return { snapshot, from, refresh, busy, error: error === key }
}

type PaymentOrder = Parameters<Payment>[0]
export function Pay({ en, order, market }: { en: boolean; order: PaymentOrder; market?: MarketView }) {
  const t = language(en)
  const { blocked } = useWallet()
  const [slippage, setLimit] = useState<0 | 50 | 100>(0)
  const payload = order ? { ...order, slippage } : undefined
  const limit = payload ? limitFor(payload) : undefined
  return (
    <>
      <div className="et-slippage">
        <span>{t('滑点容差', 'Slippage')}</span>
        <div className="ax-chips" role="group" aria-label={t('滑点容差', 'Slippage tolerance')}>
          {([0, 50, 100] as const).map((n) => (
            <button key={n} aria-pressed={n === slippage} onClick={() => setLimit(n)}>
              {n / 100}%
            </button>
          ))}
        </div>
      </div>
      <div className="et-limit">
        <span>
          {order?.action === 'sell' ? t('最低收回', 'Min received') : t('最高支出', 'Max sent')}
        </span>
        <b title={limit !== undefined ? price(limit) + ' ETH' : undefined}>
          {limit !== undefined ? price(limit) + ' ETH' : '—'}
        </b>
      </div>
      <div className="et-actions">
        {blocked ? (
          <WalletPaused en={en} />
        ) : market && market.status !== 'open' ? (
          <a className="ax-primary" href={terminalLink('/portfolio/', en, '#round-' + market.marketId)}>
            {t('查看本轮结算', 'View settlement')} <ArrowUpRight size={16} />
          </a>
        ) : (
          <OrderButton en={en} order={payload}>
            {t('核对订单', 'Review order')}
            {order
              ? ' · ' + (order.action === 'buy' ? t('买入', 'Buy') : t('卖出', 'Sell')) + ' ' + order.side
              : ''}
          </OrderButton>
        )}
      </div>
      {!blocked && <AccountLine en={en} />}
    </>
  )
}

export function WalletSummary({
  en,
  feed,
  offline,
}: {
  en: boolean
  feed?: MarketFeed
  offline: boolean
}) {
  const t = language(en)
  const { snapshot, from, error } = useHoldings()
  const { show, blocked, ready } = useWallet()
  if (blocked) return null
  return (
    <section className="ax-pane et-summary">
      <div className="ax-section-title">
        <h2>
          <WalletCards size={19} />
          {t('钱包持仓', 'Wallet positions')}
        </h2>
        <a href={terminalLink('/portfolio/', en)}>
          {t('查看持仓', 'Portfolio')}
          <ArrowUpRight size={15} />
        </a>
      </div>
      {!from ? (
        <>
          <div className="et-ghost">
            <Wallet size={26} />
            <strong>{t('使用钱包查看余额和份额', 'View your balance and shares')}</strong>
            <p>
              {t(
                '登录只签署一次性消息，不会请求转账。',
                'Sign a one-time message to log in. No transfer is requested.',
              )}
            </p>
            <button className="ax-secondary" disabled={!ready} onClick={() => show(vibenet.chain)}>
              {t('钱包登录', 'Wallet sign-in')}
            </button>
          </div>
        </>
      ) : !snapshot || error || offline ? (
        <p role="status" className="et-ghost">
          {error || offline
            ? t('暂时无法验证持仓。', 'Could not verify positions.')
            : t('正在获取链上余额…', 'Reading balance…')}
        </p>
      ) : (
        <>
          <div className="et-balance">
            <span>{t('可用余额', 'Available balance')}</span>
            <strong title={price(snapshot.account.balanceWei)}>
              {compact(snapshot.account.balanceWei, 8)} <small>ETH</small>
            </strong>
          </div>
          <div className="et-small-positions">
            <div>
              <span>{t('当前市场', 'Current round')}</span>
              <span>YES</span>
              <span>NO</span>
            </div>
            {snapshot.account.positions.map((p) => {
              const market = feed?.markets.find((m) => m.marketId === p.marketId)
              return (
                <div key={p.marketId}>
                  <span>
                    #{p.marketId} · {market ? products[market.kind - 1].metric[+en] : '—'}
                  </span>
                  <b>{p.claimed ? '—' : p.yesShares}</b>
                  <b>{p.claimed ? '—' : p.noShares}</b>
                </div>
              )
            })}
          </div>
        </>
      )}
      <p className="et-detail">
        {t(
          '仅限 Base Vibenet。请使用独立测试钱包，勿向合约直接转账。',
          'Base Vibenet only. Use a dedicated test wallet. Never send funds directly to the contract.',
        )}
      </p>
    </section>
  )
}

function PositionRow({
  en,
  position: p,
  market: m,
  historical,
  from,
}: {
  en: boolean
  position: Position
  market: MarketView
  historical: boolean
  from: Address
}) {
  const t = language(en)
  const product = products[m.kind - 1]
  const isProvider = m.provider.toLowerCase() === from.toLowerCase()
  const payout = m.result ? BigInt(m.result === 'YES' ? p.yesShares : p.noShares) * UNIT : undefined
  const isClosed = m.status === 'closed'
  const link = terminalLink('/web3/', en, '&market=' + m.marketId)
  const order = (action: 'claim' | 'claimLiquidity' | 'settleRound'): RequestOrder => ({
    action,
    marketId: m.marketId,
  })
  return (
    <article className="et-position" id={'round-' + m.marketId}>
      <div className="ax-row">
        <Glyph kind={m.kind} />
        <div>
          <h3>{en ? product.en : product.zh}</h3>
          <p>
            #{m.marketId} ·{' '}
            {m.result
              ? t('结果', 'Outcome') + ' ' + m.result
              : isClosed
                ? t('等待结算', 'Awaiting settlement')
                : t('截止', 'Closes') + ' ' + m.closesAt.slice(5, 16).replace('T', ' ') + ' UTC'}
            {isProvider ? ' · LP' : ''}
          </p>
        </div>
      </div>
      <div className="et-shares">
        <span className="ax-ok">
          YES <b>{p.yesShares}</b>
        </span>
        <span className="ax-bad">
          NO <b>{p.noShares}</b>
        </span>
        {payout !== undefined && (
          <span>
            {p.claimed ? t('已领取', 'Paid') : t('可领取', 'Payout')}{' '}
            <b>{price(p.claimed ? p.payoutWei : payout)} ETH</b>
          </span>
        )}
      </div>
      <div className="et-row-actions">
        {m.status === 'open' && (
          <>
            <a className="ax-secondary" href={link}>
              {t('去交易', 'Trade')} <ArrowUpRight size={15} />
            </a>
            {(['YES', 'NO'] as const).map((side) => {
              const qty = BigInt(side === 'YES' ? p.yesShares : p.noShares)
              return qty > 0n ? (
                <a
                  key={side}
                  className="ax-secondary"
                  href={
                    link +
                    '&action=sell&side=' +
                    side +
                    '&shares=' +
                    (qty > 10000n ? 10000n : qty) +
                    '#agent-order'
                  }
                >
                  {t('卖出', 'Sell')} {side}
                </a>
              ) : null
            })}
          </>
        )}
        {isClosed && (
          <OrderButton en={en} order={order('settleRound')}>
            {t('结算本轮', 'Settle round')}
          </OrderButton>
        )}
        {p.claimable && payout !== undefined && payout > 0n && (
          <OrderButton en={en} order={order('claim')}>
            {t('领取结算款', 'Claim payout')}
          </OrderButton>
        )}
        {m.status === 'resolved' &&
          isProvider &&
          !m.liquidityClaimed &&
          BigInt(m.liquidityPayoutWei) > 0n && (
            <OrderButton en={en} order={order('claimLiquidity')}>
              {t('取回流动性', 'Claim liquidity')} · {compact(m.liquidityPayoutWei)} ETH
            </OrderButton>
          )}
        {m.status === 'resolved' && !historical && (
          <details className="et-provide">
            <summary>{t('提供流动性', 'Provide liquidity')}</summary>
            <p>
              {t(
                '下一轮需投入 0.01 测试 ETH，资金锁定到结算，可能全部损失。',
                'Start the next round with 0.01 test ETH. The deposit is locked until settlement and may be lost in full.',
              )}
            </p>
            <OrderButton
              en={en}
              subtle
              order={{ action: 'openRound', kind: m.kind, confirmSeedWei: '10000000000000000' }}
            >
              {t('投入 0.01 ETH 开新一轮', 'Fund next round · 0.01 ETH')}
            </OrderButton>
          </details>
        )}
      </div>
    </article>
  )
}
function RecordRow({ en, item, from }: { en: boolean; item: RecordItem; from: Address }) {
  const t = language(en)
  const [input, setInput] = useState('')
  const [checked, mark] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, show] = useState('')
  const pending = item.status === 'pending' || item.status === 'unknown'
  const run = async (clear: boolean) => {
    if (busy) return
    setBusy(true)
    show('')
    try {
      if (clear && checked) await dismiss(from, item)
      else {
        const hash = item.hash || input.trim()
        if (!isHash(hash)) throw Error('INVALID_HASH')
        const r = await reconcile(from, item, hash as Hash)
        show(r.status === 'confirmed' ? t('已核验', 'Verified') : t('已回滚', 'Reverted'))
      }
    } catch (e) {
      show(problem(e, en))
    } finally {
      setBusy(false)
    }
  }
  const label = {
    confirmed: t('已核验', 'Verified'),
    failed: t('已回滚', 'Reverted'),
    unknown: t('结果未知', 'Uncertain'),
    pending: t('待核验', 'Pending'),
    dismissed: t('手动解除', 'Dismissed'),
  }[item.status]
  return (
    <li className="et-record">
      <div className="ax-row">
        <strong>
          {verb(item.action, en)} {item.marketId ? ' · #' + item.marketId : ''}
        </strong>
        <span
          className={item.status === 'confirmed' ? 'ax-ok' : item.status === 'failed' ? 'ax-bad' : ''}
        >
          {label}
        </span>
      </div>
      <div className="ax-row">
        <time>{new Date(item.created).toISOString().slice(5, 16).replace('T', ' ')} UTC</time>
        {item.hash ? (
          <a href={receiptLink(item.hash, en)} className="et-link">
            {short(item.hash)} <ArrowUpRight size={14} />
          </a>
        ) : (
          <span>{short(item.inputHash)}</span>
        )}
      </div>
      {pending && (
        <div className="et-pending">
          {!item.hash && (
            <label>
              {t('钱包返回的交易哈希', 'Transaction hash from wallet')}
              <input
                type="text"
                value={input}
                placeholder="0x…"

                onChange={(e) => setInput(e.target.value)}
              />
            </label>
          )}
          <button className="ax-secondary" disabled={busy} onClick={() => run(false)}>
            {busy ? <LoaderCircle size={15} className="ax-spin" /> : <RefreshCw size={15} />}
            {t('核验此笔', 'Recheck order')}
          </button>
          <details>
            <summary>{t('钱包中已取消或被替换', 'Cancelled or replaced in wallet')}</summary>
            <p>
              {t(
                '解除阻止无法撤回已发送的交易，重复交易可能产生额外支出。',
                'Dismissal cannot cancel an on-chain transaction. Another order may cost extra ETH.',
              )}
            </p>
            <label className="et-consent">
              <input type="checkbox" checked={checked} onChange={(e) => mark(e.target.checked)} />
              {t('我已在钱包中核实原交易状态', 'I checked the original request in my wallet')}
            </label>
            <button className="ax-secondary" disabled={busy || !checked} onClick={() => run(true)}>
              {t('解除提交限制', 'Dismiss pending request')}
            </button>
          </details>
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
    </li>
  )
}
function Orders({ from, en }: { from: Address; en: boolean }) {
  const [history, save] = useState<RecordItem[]>()
  const [issue, warn] = useState(false)
  const { updated } = useOrders()
  const t = language(en)
  useEffect(() => {
    let active = true
    const read = () => {
      if (!active) return
      try {
        save(journal(from))
        warn(false)
      } catch {
        warn(true)
      }
    }
    queueMicrotask(read)
    window.addEventListener('storage', read)
    window.addEventListener('px-eth-journal', read)
    return () => {
      active = false
      window.removeEventListener('storage', read)
      window.removeEventListener('px-eth-journal', read)
    }
  }, [from, updated])
  return (
    <section className="ax-pane et-records">
      <div className="ax-section-title">
        <h2>
          <History size={18} />
          {t('交易记录', 'Order history')}
        </h2>
        <a href={terminalLink('/web3/receipts/', en)}>
          {t('核验哈希', 'Check hash')}
          <ArrowUpRight size={14} />
        </a>
      </div>
      {!issue && history?.length ? (
        <ul>
          {history.map((item) => (
            <RecordRow key={item.created + item.inputHash} {...{ item, en, from }} />
          ))}
        </ul>
      ) : (
        <div className="et-ghost">
          <Files size={27} />
          {issue
            ? t('无法读取本地记录。', 'Local storage unavailable.')
            : history
              ? t('当前设备暂无交易记录', 'No orders on this device yet')
              : t('读取记录中…', 'Reading orders…')}
        </div>
      )}
      <p className="et-detail">
        {t(
          '本设备最多保留最近 100 笔钱包请求。网络重置可能导致旧回执失效，请以再次核验结果为准。',
          'Up to 100 wallet requests on this device. Network resets can invalidate past receipts. Recheck before relying on them.',
        )}
      </p>
    </section>
  )
}

export function Portfolio({ en, initial }: { en: boolean; initial?: number }) {
  const [id, choose] = useState(initial)
  const [value, update] = useState(initial ? String(initial) : '')
  const { snapshot, from, refresh, busy, error } = useHoldings(id)
  const { show, ready, blocked } = useWallet()
  const t = language(en)
  const account = snapshot?.account
  const unsettled = account?.positions.filter((p) => !p.claimed) ?? []
  const positions = unsettled.reduce((n, p) => n + BigInt(p.yesShares) + BigInt(p.noShares), 0n)
  const due = unsettled.reduce((n, p) => {
    const m = snapshot?.markets.find((row) => row.marketId === p.marketId)
    return (
      n + (p.claimable && m?.result ? BigInt(m.result === 'YES' ? p.yesShares : p.noShares) * UNIT : 0n)
    )
  }, 0n)
  return (
    <>
      <div className="ax-banner">
        <div>
          <div className="ax-title">
            <h1>
              {blocked ? t('持仓查询已暂停', 'Portfolio access paused') : t('持仓与结算', 'Portfolio')}
            </h1>
            <span>Base Vibenet</span>
          </div>
          {!blocked && (
            <p>
              {t(
                '余额、持仓和结算结果直接来自测试网合约。',
                'Balances, shares and settlement data from the testnet.',
              )}
            </p>
          )}
        </div>
        {from && (
          <div className="ax-network">
            <span className="ax-chainname">
              {short(from)} <CopyValue text={from} en={en} iconOnly />
            </span>
            <span className="ax-height">{account ? '#' + account.block.height : '—'}</span>
            <button
              className="ax-icon"
              onClick={refresh}
              aria-label={t('刷新持仓', 'Refresh positions')}
              disabled={busy}
            >
              <RefreshCw size={15} className={busy ? 'ax-spin' : ''} />
            </button>
          </div>
        )}
      </div>
      {blocked ? (
        <section className="et-join ax-pane">
          <div className="et-symbol">
            <ShieldCheck size={30} />
          </div>
          <h2>{t('浏览公开数据', 'Explore public data')}</h2>
          <WalletPaused en={en} />
          <div className="et-join-links">
            <a href={navigate(en) + 'eth/'}>
              {t('查看 ETH 市场', 'View ETH markets')} <ArrowUpRight size={15} />
            </a>
            <a href={terminalLink('/web3/receipts/', en)}>
              <Files size={16} />
              {t('核验公开回执', 'Check a public receipt')}
            </a>
          </div>
        </section>
      ) : !from ? (
        <div className="et-join ax-pane">
          <div className="et-symbol">
            <Wallet size={30} />
          </div>
          <h2>{t('用钱包查看链上持仓', 'View on-chain positions')}</h2>
          <p>
            {t(
              '用 Base Vibenet 钱包签署一次性登录消息。无需充值，资产始终由你的钱包控制。',
              'Sign a one-time message with your Base Vibenet wallet. No deposit is required. Your wallet holds your assets.',
            )}
          </p>
          <button className="ax-primary" disabled={!ready} onClick={() => show(vibenet.chain)}>
            <WalletCards size={17} />
            {t('用钱包登录', 'Wallet sign-in')}
          </button>
          <div className="et-join-links">
            <a href={navigate(en, true) + '#get_portfolio'}>
              <ShieldCheck size={16} />
              {t('Agent 持仓接口', 'Portfolio API')}
            </a>
            <a href={terminalLink('/web3/receipts/', en)}>
              <Files size={16} />
              {t('公开核验交易', 'Public receipt check')}
            </a>
          </div>
        </div>
      ) : (
        <>
          <div className="et-stats ax-pane">
            <div>
              <span>{t('可用余额', 'Available balance')}</span>
              <strong title={account ? price(account.balanceWei) + ' ETH' : undefined}>
                {account ? compact(account.balanceWei, 9) : '—'} <small>ETH</small>
              </strong>
              <a className="et-link" href="https://chain.base.org/" target="_blank" rel="noreferrer">
                {t('获取测试 ETH', 'Get test ETH')}
                <ExternalLink size={13} />
              </a>
            </div>
            <div>
              <span>
                {id
                  ? t('本轮未领取份额', 'Unclaimed shares')
                  : t('最新轮次未领取份额', 'Unclaimed shares · latest')}
              </span>
              <strong>{account ? positions.toLocaleString('en-US') : '—'}</strong>
            </div>
            <div>
              <span>
                {id ? t('本轮持仓待领', 'Claimable shares') : t('最新持仓待领', 'Share payouts · latest')}
              </span>
              <strong>
                {account ? price(due) : '—'} <small>ETH</small>
              </strong>
            </div>
          </div>
          <div className="ax-grid et-columns">
            <section className="ax-pane et-positions">
              <div className="ax-section-title">
                <h2>
                  <ArrowLeftRight size={18} />
                  {id ? t('指定轮次', 'Round') + ' #' + id : t('最新轮次', 'Latest rounds')}
                </h2>
              </div>
              <form
                className="et-filter"
                onSubmit={(e) => {
                  e.preventDefault()
                  const n = Number(value)
                  if (!n || n > 2147483647) return
                  if (n === id) void refresh()
                  else choose(n)
                }}
              >
                <input
                  value={value}
                  onChange={(e) => {
                    const n = e.target.value
                    if (/^\d{0,10}$/.test(n)) update(n)
                  }}
                  placeholder={t('输入历史轮次 ID', 'Historical market ID')}
                  aria-label={t('轮次 ID', 'Round ID')}
                  inputMode="numeric"
                />
                <button
                  disabled={!Number(value) || Number(value) > 2147483647 || busy}
                  className="ax-secondary"
                >
                  {t('查询', 'Look up')}
                </button>
                {id && (
                  <button
                    type="button"
                    className="et-link"
                    onClick={() => {
                      choose(undefined)
                      update('')
                    }}
                  >
                    {t('返回最新', 'Latest')}
                  </button>
                )}
              </form>
              {error ? (
                <div role="alert" className="et-ghost">
                  <CircleAlert size={22} />
                  {t(
                    '暂时无法读取，请检查轮次 ID 和网络。',
                    'Could not load this round. Check ID and connection.',
                  )}
                  <button onClick={refresh} className="ax-secondary">
                    {t('重试', 'Retry')}
                  </button>
                </div>
              ) : snapshot ? (
                snapshot.markets.map((m) => (
                  <PositionRow
                    key={m.marketId}
                    en={en}
                    position={snapshot.account.positions.find((p) => p.marketId === m.marketId)!}
                    market={m}
                    historical={!!id}
                    from={from}
                  />
                ))
              ) : (
                <p className="et-ghost" role="status">
                  <LoaderCircle size={20} className="ax-spin" />
                  {t('正在同步持仓…', 'Syncing positions…')}
                </p>
              )}
              <p className="et-detail">
                {t(
                  '默认显示每类最新一轮。旧轮的份额和可领款项请按 ID 查询。命中一份兑付 0.000001 测试 ETH。',
                  'Latest round per metric by default. Look up older rounds by ID. Each winning share redeems for 0.000001 test ETH.',
                )}
              </p>
            </section>
            <Orders en={en} from={from} key={from} />
          </div>
        </>
      )}
    </>
  )
}
