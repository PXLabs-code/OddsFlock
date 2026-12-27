'use client'
import {
  Activity,
  ArrowDown,
  ArrowUpRight,
  Blocks,
  ChevronRight,
  LoaderCircle,
  RefreshCw,
  TerminalSquare,
} from 'lucide-react'
import { useEffect, useReducer, useState, useSyncExternalStore } from 'react'
import { useWallet } from '@/components/wallet'
import { apiV3 } from '@/v3/checkout'
import { v3Operations } from '@/v3/protocol'
import { catalogue } from '@/v3/catalogue'
import { publicV3 } from '@/v3/config'
import type { V3Book, V3Evidence, V3Portfolio, V3Side, V3Market } from '@/v3/types'
import { language, navigate, pathPrefix, type PageProps } from '../agents/common'
import { Channel } from '../agents/channel'
import { MarketChart } from './chart'
import { MarketList } from './list'
import { TicketPanel, type Selection } from './ticket'
import { Portfolio, Verification } from './account'
import { favoriteKey, marketUrl, problem, usd, utc } from './format'

export type MarketPage = 'markets' | 'positions' | 'verify'
const subscribe = (notify: () => void) => {
  window.addEventListener('popstate', notify)
  window.addEventListener('px:v3:selection', notify)
  return () => {
    window.removeEventListener('popstate', notify)
    window.removeEventListener('px:v3:selection', notify)
  }
}
const search = () => location.search
const empty = () => ''
const goto = (id: string) => {
  const el = document.getElementById(id)
  el?.focus({ preventScroll: true })
  el?.scrollIntoView({
    block: 'start',
    behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
  })
}

function useSource(page: MarketPage, en: boolean) {
  const { session } = useWallet()
  const [book, setBook] = useState<V3Book>()
  const [portfolio, fund] = useState<V3Portfolio>()
  const [issue, warn] = useState('')
  const [loading, show] = useState(true)
  const [now, tick] = useState(0)
  const [iteration, refresh] = useReducer((n) => n + 1, 0)
  const from = session?.chainId === publicV3.chainId ? session.address : undefined
  useEffect(() => {
    const clock = () => tick(Math.floor(Date.now() / 1000))
    const timer = setInterval(clock, 1000)
    const startup = setTimeout(clock, 0)
    return () => {
      clearTimeout(startup)
      clearInterval(timer)
    }
  }, [])
  useEffect(() => {
    if (page === 'verify') return
    let active = true,
      busy = false
    const load = async () => {
      if (!active || busy || document.hidden) return
      busy = true
      show(true)
      try {
        const client = apiV3()
        const [markets, balance] = await Promise.allSettled([
          client.markets({}),
          from ? client.portfolio({ from }) : Promise.resolve(undefined),
        ])
        if (!active) return
        if (markets.status === 'fulfilled') setBook(markets.value)
        if (balance.status === 'fulfilled') fund(balance.value)
        else fund(undefined)
        warn(
          markets.status === 'rejected'
            ? problem(markets.reason, en)
            : balance.status === 'rejected'
              ? problem(balance.reason, en)
              : '',
        )
      } catch (e) {
        if (active) warn(problem(e, en))
      } finally {
        busy = false
        if (active) show(false)
      }
    }
    const boot = setTimeout(load, 0)
    const poll = setInterval(load, 22000)
    document.addEventListener('visibilitychange', load)
    return () => {
      active = false
      clearTimeout(boot)
      clearInterval(poll)
      document.removeEventListener('visibilitychange', load)
    }
  }, [page, from, en, iteration])
  const ownerData = from && portfolio?.from.toLowerCase() === from.toLowerCase() ? portfolio : undefined
  const stale =
    !!issue ||
    !book ||
    Math.abs(now - book.block.time) > 44 ||
    !!(ownerData && Math.abs(now - ownerData.block.time) > 44)
  return { book, now, portfolio: ownerData, issue, loading, stale, refresh, iteration }
}
function useEvidence(m: V3Market | undefined, iteration: number) {
  const [record, recorded] = useState<V3Evidence>()
  const marketId = m?.marketId,
    phase = m?.status
  useEffect(() => {
    if (!marketId) return
    let active = true,
      busy = false
    const read = async () => {
      if (busy || document.hidden) return
      busy = true
      try {
        const evidence = await apiV3().oracle({ marketId })
        if (active) recorded(evidence)
      } catch {
        if (active) recorded(undefined)
      } finally {
        busy = false
      }
    }
    void read()
    const retry = phase === 'closed' ? setInterval(read, 15000) : undefined
    return () => {
      active = false
      clearInterval(retry)
    }
  }, [marketId, phase, iteration])
  return record?.marketId === marketId ? record : undefined
}
function useFavorites() {
  const [stars, set] = useState<number[]>([])
  const [local, sessionOnly] = useState(false)
  useEffect(() => {
    const restore = () => {
      try {
        const data: unknown = JSON.parse(localStorage.getItem(favoriteKey) || '[]')
        if (Array.isArray(data)) set(data.filter((id) => Number.isSafeInteger(id) && id > 0 && id <= 64))
      } catch {
        sessionOnly(true)
      }
    }
    const timer = setTimeout(restore, 0)
    window.addEventListener('storage', restore)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('storage', restore)
    }
  }, [])
  const toggle = (id: number) => {
    const changed = stars.includes(id) ? stars.filter((i) => i !== id) : [...stars, id]
    set(changed)
    try {
      localStorage.setItem(favoriteKey, JSON.stringify(changed))
    } catch {
      sessionOnly(true)
    }
  }
  return { stars, toggle, local }
}
function Catalogue({ en, failed }: { en: boolean; failed: boolean }) {
  const t = language(en)
  return (
    <section className="vx-card vx-block">
      <h1>{t('加密资产价格预测', 'Crypto price markets')}</h1>
      <p>
        {failed
          ? t(
              '链上状态暂时不可用，以下仅为部署时的市场条款。暂停交易。',
              'Showing deployment terms only. Live state unavailable. Trading paused.',
            )
          : t('正在核对链上市场、资金池和合约…', 'Checking markets, reserves and contracts…')}
      </p>
      {!failed && (
        <div className="vx-skeleton" aria-hidden="true">
          <div />
          <div />
          <div />
        </div>
      )}
      <details className="vx-details" open={failed || undefined}>
        <summary>
          {t('已部署市场条款', 'Deployed markets')} · {catalogue.length}
        </summary>
        {catalogue.map(({ asset, targetE8, closesAt }, i) => (
          <a className="vx-sample" href={marketUrl(i + 1, en)} key={i}>
            <span>
              #{i + 1} {asset} ≥ {usd(targetE8)}
            </span>
            <span>{utc(closesAt)} UTC</span>
          </a>
        ))}
      </details>
    </section>
  )
}
export function MarketTerminal({ en, origin, page }: PageProps & { page: MarketPage }) {
  const t = language(en)
  const params = new URLSearchParams(useSyncExternalStore(subscribe, search, empty))
  const { now, book, portfolio, issue, loading, stale, refresh, iteration } = useSource(page, en)
  const { stars, toggle, local } = useFavorites()
  const id = Number(params.get('market'))
  const m =
    book?.markets.find((item) => item.marketId === id) ??
    book?.markets.find((item) => item.status === 'open' && item.marketId >= 3) ??
    book?.markets.find((item) => item.status === 'open') ??
    book?.markets[0]
  const selection: Selection = {
    market: m?.marketId ?? 0,
    side: params.get('side') === 'NO' ? 'NO' : 'YES',
    sell: params.get('action') === 'sell',
  }
  const evidence = useEvidence(page === 'markets' ? m : undefined, iteration)
  const [revision, select] = useReducer((n) => n + 1, 0)
  const display = (item: V3Market, side?: V3Side) => {
    const url = marketUrl(item.marketId, en) + (side ? '&side=' + side : '')
    if (location.pathname + location.search !== url) window.history.pushState({}, '', url)
    window.dispatchEvent(new Event('px:v3:selection'))
    select()
    requestAnimationFrame(() => goto(side && window.innerWidth <= 850 ? 'order' : 'price'))
  }
  const wrong = !!book && params.has('market') && m?.marketId !== id
  return (
    <div className="vx">
      <div className="vx-bar">
        <div className="vx-network">
          <span className="vx-network-name">
            <i />
            Base Vibenet
          </span>
          <span className="vx-net-pill">{t('测试网', 'Testnet')}</span>
          {page !== 'verify' && (
            <>
              <span className="vx-live">
                {book ? (
                  <>
                    <Activity size={14} className={stale ? '' : 'vx-win'} />
                    {stale
                      ? t('延迟', 'Delayed')
                      : '#' + Number(book.block.height).toLocaleString('en-US')}
                  </>
                ) : loading ? (
                  t('读取中', 'Loading')
                ) : (
                  t('离线', 'Offline')
                )}
              </span>
              <button
                className="ax-icon"
                aria-label={t('刷新区块', 'Refresh block')}
                disabled={loading}
                onClick={refresh}
              >
                <RefreshCw size={14} className={loading ? 'ax-spin' : ''} />
              </button>
            </>
          )}
        </div>
        <div className="vx-actions">
          {page === 'markets' && (
            <button className="vx-textlink vx-all" onClick={() => goto('markets')}>
              <Blocks size={14} />
              {t('市场列表', 'All markets')}
              <ArrowDown size={13} />
            </button>
          )}
          <a className="vx-connect" href={page === 'markets' ? '#connect-agent' : navigate(en, true)}>
            <TerminalSquare size={15} />
            {t('接入 Agent', 'Connect agent')}
            <ArrowUpRight size={14} />
          </a>
        </div>
      </div>
      {issue && (
        <div className="vx-note" role="alert">
          {issue}
          <button onClick={refresh} disabled={loading}>
            {loading ? <LoaderCircle className="ax-spin" size={16} /> : t('刷新', 'Retry')}
          </button>
        </div>
      )}
      {local && (
        <div className="vx-note" role="status">
          {t('浏览器无法持久保存收藏。', 'Favorites cannot be saved in this browser.')}
        </div>
      )}
      {page === 'verify' ? (
        <Verification ready={now > 0} en={en} initial={(params.get('hash') || '').slice(0, 67)} />
      ) : page === 'positions' ? (
        <Portfolio en={en} now={now} book={book} portfolio={portfolio} refresh={refresh} />
      ) : (
        <>
          {wrong && (
            <div className="vx-note" role="alert">
              {t(
                '此 ID 不在本次部署中，请重新选择。',
                'Unknown market ID. Choose a market from this release.',
              )}
              <a href={navigate(en)}>
                {t('返回', 'Reset')}
                <ChevronRight size={15} />
              </a>
            </div>
          )}
          <div className="vx-layout">
            <div className="vx-left">
              {book && m ? (
                <>
                  <div className="vx-chart-panel" id="price" tabIndex={-1}>
                    <MarketChart
                      en={en}
                      m={m}
                      starred={stars.includes(m.marketId)}
                      toggle={() => toggle(m.marketId)}
                      browse={() => goto('markets')}
                    />
                  </div>

                  <MarketList
                    en={en}
                    markets={book.markets}
                    current={m.marketId}
                    display={display}
                    favorites={stars}
                    toggle={toggle}
                  />
                </>
              ) : (
                <Catalogue en={en} failed={!!issue} />
              )}
            </div>
            <div className="vx-right">
              {book && m && (
                <TicketPanel
                  key={[selection.market, selection.side, selection.sell, revision].join('-')}
                  en={en}
                  m={m}
                  selection={selection}
                  stale={stale || wrong}
                  evidence={evidence}
                  refresh={refresh}
                  now={now}
                  portfolio={portfolio}
                />
              )}
              <div className="vx-channel">
                <Channel en={en} origin={origin} />
                <nav
                  className="vx-card vx-block vx-directory"
                  aria-label={t('Agent 工具', 'Agent tools')}
                >
                  <div className="vx-between">
                    <h2>{t('V3 工具', 'V3 tools')}</h2>
                    <a
                      className="vx-textlink"
                      href={pathPrefix + '/api/v3/'}
                      target="_blank"
                      rel="noreferrer"
                    >
                      REST API <ArrowUpRight size={14} />
                    </a>
                  </div>
                  {v3Operations.map((op) => (
                    <a href={navigate(en, true) + '#' + op.name} key={op.key}>
                      {op.name}
                      <ChevronRight size={14} />
                    </a>
                  ))}
                </nav>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
