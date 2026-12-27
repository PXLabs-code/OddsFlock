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
import { ServiceError } from '@/agents/protocol'
import { v3Operations } from '@/v3/protocol'
import { seriesBySlug } from '@/v31/series/registry'
import { SeriesContext, SeriesSwitch, useSeries } from './series'
import type { V3Book, V3Evidence, V3Portfolio, V3Side, V3Market } from '@/v3/types'
import { language, navigate, pathPrefix, type PageProps } from '../agents/common'
import { Channel } from '../agents/channel'
import { useQuoteFromLink } from '../agents/quote-language'
import { MarketChart } from './chart'
import { MarketList } from './list'
import { AgentIcon } from '../v31/avatar'
import { TicketPanel, type Selection } from './ticket'
import { Portfolio, Verification } from './account'
import { favoritesFor, marketUrl, problem, usd, utc } from './format'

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
  const { net } = useSeries()
  const { session } = useWallet()
  const [book, setBook] = useState<V3Book>()
  const [portfolio, fund] = useState<V3Portfolio>()
  const [issue, warn] = useState('')
  const [nextRead, retryAt] = useState(0)
  const [loading, show] = useState(true)
  const [now, tick] = useState(0)
  const [iteration, refresh] = useReducer((n) => n + 1, 0)
  const from = session?.chainId === net.chainId ? session.address : undefined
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
    let timer: ReturnType<typeof setTimeout> | undefined
    let blockedUntil = 0
    let consecutiveFailures = 0
    const load = async () => {
      if (!active || busy || document.hidden) return
      const remaining = blockedUntil - Date.now()
      if (remaining > 0) {
        clearTimeout(timer)
        timer = setTimeout(load, remaining)
        return
      }
      busy = true
      clearTimeout(timer)
      retryAt(0)
      show(true)
      let backoff = 22000
      try {
        const client = apiV3(net)
        const [markets, balance] = await Promise.allSettled([
          client.markets({}),
          from ? client.portfolio({ from }) : Promise.resolve(undefined),
        ])
        if (!active) return
        if (markets.status === 'fulfilled') setBook(markets.value)
        if (balance.status === 'fulfilled') fund(balance.value)
        else fund(undefined)
        const error =
          markets.status === 'rejected'
            ? markets.reason
            : balance.status === 'rejected'
              ? balance.reason
              : undefined
        if (markets.status === 'rejected' || balance.status === 'rejected') {
          // Retry only a read of the market and positions. No quote, consent
          // or prior transaction is ever reused by the timer.
          consecutiveFailures++
          if (
            error instanceof ServiceError &&
            error.code === 'RPC_UNAVAILABLE' &&
            error.status === 503 &&
            error.retryAfterSeconds === 10
          ) {
            if (consecutiveFailures === 1) backoff = 10000
            blockedUntil = Date.now() + 10000
            retryAt(blockedUntil)
          }
          warn(problem(error, en))
        } else {
          consecutiveFailures = 0
          warn('')
        }
      } catch (e) {
        if (active) warn(problem(e, en))
      } finally {
        busy = false
        if (active) {
          show(false)
          timer = setTimeout(load, backoff)
        }
      }
    }
    const boot = setTimeout(load, 0)
    document.addEventListener('visibilitychange', load)
    return () => {
      active = false
      clearTimeout(boot)
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', load)
    }
  }, [page, from, en, iteration, net])
  const ownerData = from && portfolio?.from.toLowerCase() === from.toLowerCase() ? portfolio : undefined
  const stale =
    !!issue ||
    !book ||
    Math.abs(now - book.block.time) > 44 ||
    !!(ownerData && Math.abs(now - ownerData.block.time) > 44)
  const cooldown = nextRead && now ? Math.max(0, Math.floor(nextRead / 1000) - now) : 0
  return { book, now, portfolio: ownerData, issue, loading, stale, refresh, iteration, cooldown }
}
function useEvidence(m: V3Market | undefined, iteration: number) {
  const { net } = useSeries()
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
        const evidence = await apiV3(net).oracle({ marketId })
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
  }, [marketId, phase, iteration, net])
  return record?.marketId === marketId ? record : undefined
}
function useFavorites() {
  const favoriteKey = favoritesFor(useSeries().net.address)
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
  }, [favoriteKey])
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
  const { catalogue, slug } = useSeries()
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
          <a className="vx-sample" href={marketUrl(i + 1, en, slug)} key={i}>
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
export function MarketTerminal(props: PageProps & { page: MarketPage }) {
  const params = new URLSearchParams(useSyncExternalStore(subscribe, search, empty))
  const chosen = params.getAll('series')
  const selection = chosen.length <= 1 ? seriesBySlug(chosen[0] ?? 'v3') : undefined
  const t = language(props.en)
  if (!selection)
    return (
      <div className="vx">
        <section className="vx-card vx-block vx-unknown" role="alert">
          <h1>{t('未收录的市场系列', 'Unrecognized market series')}</h1>
          <p>
            {t(
              '该地址不在已核验的合约列表中，无法发起交易。',
              'No verified contract matches this series. Trading disabled.',
            )}
          </p>
          <a className="vx-textlink" href={navigate(props.en)}>
            {t('返回市场', 'Return to markets')} <ChevronRight size={15} />
          </a>
        </section>
      </div>
    )
  const allowed = (key: string, pattern: RegExp) =>
    !params.has(key) || (params.getAll(key).length === 1 && pattern.test(params.get(key)!))
  if (
    (props.page === 'markets' &&
      (!allowed('market', /^[1-9][0-9]?$/) ||
        Number(params.get('market')) > selection.catalogue.length ||
        !allowed('side', /^(?:YES|NO)$/) ||
        !allowed('action', /^(?:buy|sell)$/))) ||
    (props.page === 'verify' && params.getAll('hash').length > 1)
  ) {
    const reset =
      navigate(props.en) +
      (props.page === 'verify' ? 'verify/' : '') +
      (selection.slug === 'v3' ? '' : '?series=' + selection.slug)
    return (
      <div className="vx">
        <section role="alert" className="vx-card vx-block vx-unknown">
          <h1>{t('无法识别该链接', 'Invalid market link')}</h1>
          <p>
            {t(
              '链接中的市场、方向或交易参数无效或重复。请返回本系列重新选择。',
              'A market, side or transaction parameter is invalid or repeated. Choose the intended market again.',
            )}
          </p>
          <a className="vx-textlink" href={reset}>
            {t('返回当前系列', 'Back to this series')} <ChevronRight size={15} />
          </a>
        </section>
      </div>
    )
  }
  return (
    <SeriesContext.Provider value={selection}>
      <SelectedTerminal {...props} key={selection.slug} />
    </SeriesContext.Provider>
  )
}
function SelectedTerminal({ en, origin, page }: PageProps & { page: MarketPage }) {
  const { slug, query } = useSeries()
  const { blocked } = useWallet()
  const t = language(en)
  const params = new URLSearchParams(useSyncExternalStore(subscribe, search, empty))
  const { now, book, portfolio, issue, loading, stale, refresh, iteration, cooldown } = useSource(
    page,
    en,
  )
  const { stars, toggle, local } = useFavorites()
  const preview = useQuoteFromLink(slug, blocked && page === 'markets')
  const id = Number(params.get('market') ?? preview?.market ?? 0)
  const m =
    book?.markets.find((item) => item.marketId === id) ??
    book?.markets.find(
      (item) =>
        item.status === 'open' &&
        (slug === 'v3' ? item.marketId >= 3 : slug.includes('-hour-') ? item.marketId % 5 === 3 : true),
    ) ??
    book?.markets.find((item) => item.status === 'open') ??
    book?.markets[0]
  const restored = preview && preview.market === m?.marketId ? preview : undefined
  const selection: Selection = {
    market: m?.marketId ?? 0,
    side: (restored?.no ?? params.get('side') === 'NO') ? 'NO' : 'YES',
    sell: restored?.sell ?? params.get('action') === 'sell',
    qty: restored?.qty,
  }
  const evidence = useEvidence(page === 'markets' ? m : undefined, iteration)
  const [revision, select] = useReducer((n) => n + 1, 0)
  const display = (item: V3Market, side?: V3Side) => {
    const url = marketUrl(item.marketId, en, slug) + (side ? '&side=' + side : '')
    if (location.pathname + location.search + location.hash !== url) window.history.pushState({}, '', url)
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
                disabled={loading || cooldown > 0}
                onClick={refresh}
              >
                <RefreshCw size={14} className={loading ? 'ax-spin' : ''} />
              </button>
            </>
          )}
        </div>
        <SeriesSwitch en={en} page={page} />
        <div className="vx-actions">
          {page === 'markets' && (
            <button className="vx-textlink vx-all" onClick={() => goto('markets')}>
              <Blocks size={14} />
              {t('市场列表', 'All markets')}
              <ArrowDown size={13} />
            </button>
          )}
          <a
            className="vx-connect"
            href={page === 'markets' ? '#connect-agent' : navigate(en, true) + '?series=' + slug}
          >
            <TerminalSquare size={15} />
            {t('接入 Agent', 'Connect agent')}
            <ArrowUpRight size={14} />
          </a>
        </div>
      </div>
      {page === 'markets' && blocked && (
        <a className="vx-replay-entry" href={navigate(en) + 'agents/?scope=internal'}>
          <span className="vx-replay-art" aria-hidden="true">
            <AgentIcon family="Axis" />
            <AgentIcon family="Band" />
            <AgentIcon family="Venue" />
          </span>
          <span className="vx-replay-copy">
            <strong>{t('比较 50 个模拟策略', 'Compare 50 simulated strategies')}</strong>
            <span>
              {t(
                '对比准确度与盈亏。104 个市场共享 8 组行情。',
                'Compare accuracy and P&L across 104 markets sharing 8 historical prices.',
              )}
            </span>
          </span>
          <span className="vx-replay-action">{t('查看回放', 'View replays')}</span>
        </a>
      )}
      {issue && (
        <div className="vx-note" role="alert">
          {issue}
          <button onClick={refresh} disabled={loading || cooldown > 0}>
            {loading ? (
              <LoaderCircle className="ax-spin" size={16} />
            ) : cooldown ? (
              t('稍后刷新', 'Retry in') + ' ' + cooldown + 's'
            ) : (
              t('刷新', 'Retry')
            )}
          </button>
        </div>
      )}
      {local && (
        <div className="vx-note" role="status">
          {t('浏览器无法持久保存收藏。', 'Favorites cannot be saved in this browser.')}
        </div>
      )}
      {page === 'verify' ? (
        <Verification
          key={params.get('hash') ?? ''}
          ready={now > 0}
          en={en}
          initial={(params.get('hash') || '').slice(0, 67)}
        />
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
              <a href={navigate(en) + query}>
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
                  key={[selection.market, selection.side, selection.sell, selection.qty, revision].join(
                    '-',
                  )}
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
                <Channel en={en} origin={origin} slug={slug} />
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
                  <a href={pathPrefix + '/api/v31/'}>
                    {t('系列与代理接口', 'Series & agent APIs')} <ArrowUpRight size={14} />
                  </a>
                  {v3Operations.map((op) => (
                    <a
                      href={navigate(en, true) + (blocked ? '?series=' + slug : '') + '#' + op.name}
                      key={op.key}
                    >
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
