'use client'
import { useState, useEffect, type ReactNode } from 'react'
import {
  Activity,
  Boxes,
  Braces,
  Clock3,
  FileCheck2,
  RefreshCw,
  Radio,
  ShieldCheck,
  TriangleAlert,
} from 'lucide-react'
import { apiRoot, names, type Leg, type Side } from '@/agents/protocol'
import { vibenet } from '@/eth/deployment'
import { networks } from '@/web3/networks'
import { Channel } from './channel'
import { CopyValue, language, navigate, pathPrefix, type PageProps } from './common'
import { useFeed } from './feed'
import { Impact } from './impact'
import { closeLabel, compact, Glyph, percent, price, products } from './products'
import { Ticket, type Payment } from './ticket'
import { simulate } from '@/agents/simulate'
import { useWallet } from '../wallet'
import { useQuoteFromLink, useQuoteLink } from './quote-language'

type WorkspaceProps = PageProps & {
  pay?: Payment
  below?: (m: ReturnType<typeof useFeed>['feed'], offline: boolean) => ReactNode
  initial?: { market?: number; no?: boolean; sell?: boolean; qty?: string }
}
export function EthMarkets(props: PageProps) {
  const { blocked } = useWallet()
  const initial = useQuoteFromLink('eth-v2', blocked)
  return <Workspace {...props} key={JSON.stringify(initial)} initial={initial} />
}
export function Workspace({ en, origin, pay, below, initial }: WorkspaceProps) {
  const t = language(en)
  const { blocked } = useWallet()
  const { feed, status, refresh, refreshing } = useFeed()
  const [selection, pickMarket] = useState<number | undefined>(initial?.market)
  const [side, pick] = useState<Side>(initial?.no ? 'NO' : 'YES')
  const [buy, direction] = useState(!initial?.sell)
  const [qty, setQty] = useState(initial?.qty || (pay ? '100' : '2500'))
  const [history, record] = useState<Leg[]>([])
  const [paper, mode] = useState(false)
  const offline = status === 'offline'
  const market =
    feed?.markets.find((m) => m.marketId === selection) ??
    (selection ? undefined : (feed?.markets.find((m) => m.status === 'open') ?? feed?.markets[0]))
  const selectedId = market?.marketId
  useQuoteLink(
    blocked && !pay && !paper && market?.status === 'open'
      ? { series: 'eth-v2', market: market.marketId, side, buy, qty }
      : undefined,
    blocked && !pay && initial?.market && initial.market === selectedId ? 'agent-order' : undefined,
  )
  useEffect(() => {
    let active = true
    if (selectedId && selection === undefined)
      queueMicrotask(() => {
        if (active) pickMarket((prev) => prev ?? selectedId)
      })
    return () => {
      active = false
    }
  }, [selectedId, selection])
  const at = feed ? Date.parse(feed.block.time) : 0
  const time = (iso: string) => new Date(iso).toISOString().replace('T', ' ').slice(5, 16) + ' UTC'
  const current = market ? products[market.kind - 1] : undefined
  const open = feed?.markets.filter((m) => m.status === 'open').length ?? 0
  const title = pay
    ? blocked
      ? t('ETH 滑点试算', 'ETH slippage preview')
      : t('链上交易', 'On-chain trading')
    : t('AI Agent 预测市场', 'AI agent prediction markets')
  const previous = history.length && paper ? simulate(history) : undefined
  return (
    <>
      <div className="ax-banner">
        <div>
          <div className="ax-title">
            <h1>{title}</h1>
            <span>{t('ETH 开发网', 'Test ETH')}</span>
          </div>
          <p>
            {blocked
              ? pay
                ? t(
                    '调整份额和滑点，查看报价上限或下限。不会发送交易。',
                    'Adjust shares and slippage to estimate price limits without sending a transaction.',
                  )
                : t(
                    '查询测试 ETH 市场，获取报价或回放策略。无需连接钱包。',
                    'Explore test ETH markets, quotes and replays without a wallet.',
                  )
              : pay
                ? t(
                    '用原生测试 ETH 买卖 YES / NO 份额，订单由你的钱包签名。',
                    'Trade YES and NO with native test ETH. Keep control of your wallet.',
                  )
                : t(
                    '用 MCP 或 REST API 查询行情，用钱包签署 ETH 订单。',
                    'Discover markets and quote ETH orders via MCP or REST. Sign with your own wallet.',
                  )}
          </p>
        </div>
        <div className="ax-network">
          <div className="ax-chainname">
            <span className={'ax-status ' + status} />
            Base Vibenet
          </div>
          <span title={feed?.block.time} className="ax-height">
            {offline ? t('离线', 'Offline') : feed ? '#' + feed.block.height : t('同步中', 'Syncing')}
          </span>
          <button
            className="ax-icon"
            aria-label={t('刷新区块', 'Refresh block')}
            disabled={refreshing}
            onClick={refresh}
          >
            <RefreshCw size={15} className={refreshing ? 'ax-spin' : ''} />
          </button>
        </div>
      </div>
      {offline && (
        <div className="ax-notice" role="status">
          <TriangleAlert size={17} />
          <span>
            {feed
              ? t('区块数据已过期，实时报价已暂停。', 'Last known block is stale. Live quotes paused.')
              : t(
                  '暂时无法验证测试网，当前仅显示合约定义。',
                  'Cannot verify the testnet. Only contract definitions are shown.',
                )}
          </span>
          {!pay && <button onClick={() => mode(true)}>{t('使用策略回放', 'Try replay')}</button>}
        </div>
      )}
      {!offline && selection && !market && feed && (
        <div role="alert" className="ax-notice">
          <TriangleAlert size={17} />
          {t(
            '当前市场已不含该轮次，请重新选择。',
            'This round is no longer listed. Select another market.',
          )}
        </div>
      )}
      {feed && !open && !offline && (
        <div role="status" className="ax-notice">
          <Clock3 size={17} />
          {blocked
            ? t('当前轮次已到期。', 'All current rounds have closed.')
            : t(
                '当前轮次均已到期。可先结算，再为新一轮提供流动性。',
                'All current rounds have closed. Settle one, then fund a new round.',
              )}{' '}
          <a
            className="ax-go-trade"
            href={blocked ? navigate(en) : pathPrefix + '/portfolio/?lang=' + (en ? 'en' : 'zh')}
          >
            {blocked ? t('查看其他市场', 'Browse markets') : t('前往结算', 'Settle a round')} ↗
          </a>
        </div>
      )}
      <div className={pay ? 'ax-grid et-grid' : 'ax-grid'}>
        <section className="ax-pane ax-book" aria-labelledby="ax-markets-title">
          <div className="ax-section-title">
            <h2 id="ax-markets-title">
              <Activity size={20} />
              {t('链上市场', 'On-chain markets')}
              {feed && !offline && (
                <span className="ax-count">
                  {open} {t('交易中', 'open')}
                </span>
              )}
            </h2>
            <a target="_blank" rel="noreferrer" href={pathPrefix + apiRoot + 'markets/'}>
              <Braces size={15} />
              JSON
            </a>
          </div>
          <div className="ax-table">
            <div aria-hidden="true" className="ax-table-head">
              <span>{t('预测事件', 'Market')}</span>
              <span>{t('距截止', 'Time left')}</span>
              <span>YES</span>
              <span>NO</span>
            </div>
            {products.map((product) => {
              const m = feed?.markets.find((row) => row.kind === product.kind)
              const active = !!m && !paper && market?.marketId === m.marketId
              const when = m ? closeLabel(m, en, at) : product.duration[+en]
              const dim = m?.status !== 'open' || offline
              const select = (s?: Side) => {
                if (m) {
                  pickMarket(m.marketId)
                  mode(false)
                  if (s) {
                    pick(s)
                    if (matchMedia('(max-width:780px)').matches)
                      document.getElementById('agent-order')?.scrollIntoView({ block: 'start' })
                  }
                }
              }
              return (
                <div
                  key={product.kind}
                  className={'ax-entry' + (active ? ' is-active' : '') + (dim ? ' is-muted' : '')}
                >
                  <button
                    className="ax-pick"
                    aria-pressed={active}
                    onClick={() => select()}
                    disabled={!m}
                  >
                    <Glyph kind={product.kind} />
                    <span className="ax-event">
                      <strong>{en ? product.en : product.headline}</strong>
                      <span className="ax-event-meta">
                        {m && <span className="ax-id">#{m.marketId}</span>}
                        <span className={m ? 'ax-mobile-metric' : ''}>{product.metric[+en]}</span>
                        {m && (
                          <span
                            className="ax-round-values"
                            title={price(m.volumeWei) + ' ETH · ' + price(m.collateralWei) + ' ETH'}
                          >
                            {t('成交', 'Vol.')} {compact(m.volumeWei, 6)} ETH · {t('抵押', 'Backing')}{' '}
                            {compact(m.collateralWei, 6)} ETH
                          </span>
                        )}
                        <span className="ax-mobile-time">
                          <Clock3 size={12} />
                          {when}
                        </span>
                      </span>
                    </span>
                    <span className="ax-time">
                      <Clock3 size={13} />
                      {when}
                    </span>
                  </button>
                  {(['YES', 'NO'] as const).map((outcome) => (
                    <button
                      key={outcome}
                      className={outcome === 'YES' ? 'ax-yes' : 'ax-no'}
                      disabled={dim}
                      onClick={() => select(outcome)}
                      aria-pressed={active && side === outcome}
                      aria-label={
                        (en ? product.en : product.zh) +
                        ' ' +
                        outcome +
                        ' ' +
                        (m ? percent(outcome === 'YES' ? m.yesBps : m.noBps) : '')
                      }
                    >
                      <span>{outcome}</span>
                      {m ? percent(outcome === 'YES' ? m.yesBps : m.noBps) : '—'}
                    </button>
                  ))}
                </div>
              )
            })}
          </div>
          <div className="ax-book-foot">
            <span>
              <ShieldCheck size={15} />
              {t('合约', 'Contract')}{' '}
              <a
                target="_blank"
                rel="noreferrer"
                title={vibenet.address}
                href={networks[84538453].explorer}
              >
                {vibenet.address.slice(0, 6)}…{vibenet.address.slice(-4)}
              </a>
              <CopyValue
                iconOnly
                className="ax-icon"
                title={t('复制完整合约地址', 'Copy contract address')}
                en={en}
                text={vibenet.address}
              />
            </span>
            <span>
              <Radio size={14} />
              {t('每 30 秒刷新', 'Refreshes every 30s')}
            </span>
          </div>
        </section>
        {!pay && <Channel origin={origin} en={en} />}
        {pay && (
          <Ticket
            {...{
              en,
              market,
              offline,
              side,
              qty,
              buy,
              paper,
              setQty,
              pick,
              direction,
              mode,
              history,
              record,
              pay,
            }}
          />
        )}
        <Impact
          en={en}
          market={market}
          offline={offline}
          buy={buy}
          side={side}
          paper={paper}
          previous={previous}
          shares={Math.min(10000, Math.max(1, Number(qty)))}
          setShares={(n) => setQty(String(n))}
        />
        {!pay && (
          <Ticket
            {...{
              en,
              market,
              offline,
              side,
              qty,
              buy,
              paper,
              setQty,
              pick,
              direction,
              mode,
              history,
              record,
            }}
          />
        )}
        {below?.(feed, offline)}
        <section className="ax-pane ax-rules">
          <div className="ax-section-title">
            <h2>
              <FileCheck2 size={18} />
              {t('结算规则', 'Resolution')}
            </h2>
            {market && !paper && <span className="ax-secondary-label">{time(market.closesAt)}</span>}
          </div>
          <p>
            {paper
              ? t(
                  '回放从一个新建的 50 / 50 资金池开始，只在当前页面保留订单，同时计算 YES 和 NO 两种结算结果。',
                  'Each replay starts from a fresh 50/50 pool. Orders stay on this page. Both outcomes are evaluated.',
                )
              : current && market
                ? en
                  ? market.rules
                  : current.rule
                : t(
                    '只提供由合约按链上指标结算的二元市场。',
                    'Only contract-resolved metric rounds are available.',
                  )}
          </p>
          {!paper && market && (
            <div className="ax-progress">
              <span>{t('当前进度', 'Progress')}</span>
              <progress
                aria-label={t('结算指标进度', 'Settlement progress')}
                max={Number(market.progress.target)}
                value={Number(market.progress.value)}
              />
              <b>
                {market.kind === 1 ? price(market.progress.value) : market.progress.value} /{' '}
                {market.kind === 1 ? price(market.progress.target) : market.progress.target}{' '}
                {market.kind === 1
                  ? 'ETH'
                  : market.kind === 2
                    ? t('地址', 'addresses')
                    : t('份', 'shares')}
              </b>
            </div>
          )}
          {market && !paper && (
            <div className="ax-stake">
              <span>
                {t('成交额', 'Volume')} <b>{compact(market.volumeWei, 8)} ETH</b>
              </span>
              <span>
                {t('剩余抵押', 'Remaining backing')} <b>{compact(market.collateralWei, 8)} ETH</b>
              </span>
              {market.status !== 'open' && !blocked && (
                <a
                  href={
                    pathPrefix + '/portfolio/?lang=' + (en ? 'en' : 'zh') + '#round-' + market.marketId
                  }
                >
                  {t('持仓与结算', 'Portfolio and settlement')} ↗
                </a>
              )}
            </div>
          )}
          <p className="ax-small">
            {t(
              '每份命中兑付 0.000001 测试 ETH，未命中为零。链上活动能影响指标，仅适合测试。',
              'A winning share pays 0.000001 test ETH. A losing share pays zero. Activity can affect these test metrics.',
            )}
          </p>
        </section>
        {!pay && (
          <section className="ax-pane ax-tools">
            <div className="ax-section-title">
              <h2>
                <Boxes size={18} />
                {t('工具目录', 'Tool directory')}
              </h2>
              <a href={navigate(en, true)}>{t('全部文档', 'All docs')}</a>
            </div>
            <div>
              {Object.values(names).map((name) => (
                <a key={name} href={navigate(en, true) + '#' + name}>
                  {name}
                </a>
              ))}
            </div>
          </section>
        )}
      </div>
      <noscript>
        <p>
          {t(
            '无需 JavaScript 即可通过以下链接使用服务。',
            'No JavaScript is required for direct API access.',
          )}
        </p>
        <a href={pathPrefix + apiRoot}>{t('读取服务清单', 'Read the manifest')}</a>
      </noscript>
    </>
  )
}
