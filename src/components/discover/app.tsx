'use client'
import Link from 'next/link'
import { useState, useEffect } from 'react'
import {
  ChartNoAxesColumnIncreasing,
  ArrowLeft,
  Star,
  Bell,
  Layers,
  Bot,
  HelpCircle,
  Search,
  Moon,
  Sun,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react'
import { type Target, type Source, key, defaults, type Rules, windows } from '@/v7/model'
import { type Book, valid } from '@/v7/simulation'
import { Mark } from '../v4/art'
import { Form, Modal, Identity, StarButton } from './bits'
import { filterRows, Ranking, clear, type Metric } from './board'
import { useAccounts, useBoard, now } from './data'
import { Detail, type View } from './detail'
import { Portfolio, AlertPanel } from './portfolio'
import './discover.css'

const tabs = [
  ['wallet', '钱包榜', ChartNoAxesColumnIncreasing],
  ['agent', 'Agent 榜', Bot],
  ['books', '我的跟单', Layers],
  ['stars', '我的收藏', Star],
] as const
type Tab = (typeof tabs)[number][0]
type Overlay = 'rules' | 'alerts' | 'setup' | 'adjust' | null
const simple = (r: Target): Target => ({ source: r.source, address: r.address, name: r.name })
export function Discover({ published = false }: { published?: boolean }) {
  const a = useAccounts()
  const [tab, setTab] = useState<Tab>('wallet')
  const [reload, load] = useState(0)
  const [periods, period] = useState({ wallet: 'month', agent: '30d' })
  const [metric, sort] = useState<Metric>('pnl')
  const [filters, filter] = useState(clear)
  const [q, search] = useState('')
  const [page, paginate] = useState(1)
  const [pin, pick] = useState('')
  const [opened, open] = useState<Target | null>(null)
  const [view, show] = useState<View>('activity')
  const [dialog, modal] = useState<Overlay>(null)
  const [notify, alertFor] = useState<Target | null>(null)
  const [active, select] = useState('')
  const [dark, theme] = useState(false)
  const [config, change] = useState<Record<Source, Rules>>({
    wallet: defaults('wallet'),
    agent: defaults('agent'),
  })
  const [editing, edit] = useState<Book>()
  const source = opened?.source ?? (tab === 'agent' ? 'agent' : 'wallet')
  const isAgent = source === 'agent'
  const windowName = periods[source]
  const labels: Record<string, string> = windows[source]
  const main = tab === 'agent' || tab === 'wallet'
  const { data, failed } = useBoard(source, windowName, reload, main || !!opened)
  const rows = filterRows(data, metric, filters, q)
  const n = Math.min(page, Math.max(1, Math.ceil(rows.length / 7)))
  const slice = rows.slice((n - 1) * 7, n * 7)
  const row = opened
    ? data?.rows.find((x) => x.address === opened.address)
    : (rows.find((x) => x.address === pin) ?? slice[0])
  const current = opened ?? row
  function go(next: Tab) {
    setTab(next)
    open(null)
    modal(null)
    search('')
    paginate(1)
    pick('')
    filter(clear)
    sort('pnl')
    window.scrollTo(0, 0)
  }
  useEffect(() => {
    const back = () => {
      open(null)
      modal(null)
    }
    window.addEventListener('popstate', back)
    return () => window.removeEventListener('popstate', back)
  }, [])
  function inspect(t: Target, v: View = 'activity') {
    if (!opened)
      window.history.pushState({ ...window.history.state, oddsDetail: true }, '', window.location.href)
    open(simple(t))
    show(v)
    modal(null)
    window.scrollTo(0, 0)
  }
  function reset() {
    pick('')
    paginate(1)
  }
  function alerts(t: Target | null) {
    alertFor(t)
    modal('alerts')
  }
  function start(t: Target) {
    const id = key(t),
      at = now(),
      rules = config[t.source]
    if (!a.saved.books.some((b) => key(b.target) === id)) {
      if (!valid(rules)) return
      const newBook: Book = {
        target: simple(t),
        rules,
        started: at,
        since: at,
        updated: at,
        paused: false,
        fills: [],
      }
      if (
        !a.save((s) =>
          s.books.some((b) => key(b.target) === id) ? s : { ...s, books: [newBook, ...s.books] },
        )
      )
        return
    }
    select(id)
    go('books')
  }
  const form = current ? (
    <Form
      t={current}
      rules={config[source]}
      change={(v) => {
        if (!opened) pick(current.address)
        change({ ...config, [source]: v.mode === 'fixed' ? { ...v, cap: v.value } : v })
      }}
      inspect={opened ? undefined : () => inspect(current)}
      existing={a.saved.books.some((b) => key(b.target) === key(current))}
      start={() => start(current)}
      activeReplay={!!opened && view === 'replay'}
      replay={() => {
        if (opened && view === 'replay') {
          modal(null)
          document.querySelector('.discovery .history')?.scrollIntoView({ block: 'start' })
        } else inspect(current, 'replay')
      }}
    />
  ) : null
  const boardTitle = isAgent ? 'Agent 收益榜' : '钱包收益榜'
  const hasAlerts = !!a.pass && a.saved.alerts.some((w) => w.recent.length)
  const nav = (
    <nav aria-label="主导航">
      {tabs.map(([id, label, Icon]) => (
        <button key={id} aria-current={tab === id ? 'page' : undefined} onClick={() => go(id)}>
          <Icon size={21} />
          {label}
        </button>
      ))}
    </nav>
  )
  return (
    <div className="discovery">
      <header>
        <div className="bound topline">
          <button className="brand" onClick={() => go('wallet')}>
            <Mark />
            OddsFlock
          </button>
          {nav}
          {main && !opened && (
            <label className="searchbox">
              <Search size={17} />
              <input
                type="search"
                aria-label="名称或地址"
                placeholder={isAgent ? '搜索 Agent 或地址' : '搜索钱包名称或地址'}
                value={q}
                onChange={(e) => {
                  reset()
                  search(e.target.value)
                }}
              />
              {q && (
                <button aria-label="清除搜索" onClick={() => search('')}>
                  <X size={15} />
                </button>
              )}
            </label>
          )}
          <button
            className="icon theme"
            onClick={() => {
              document.documentElement.classList.toggle('dark', !dark)
              theme(!dark)
            }}
            aria-label="切换主题"
          >
            {dark ? <Sun size={19} /> : <Moon size={19} />}
          </button>
          <button
            title="订阅与提醒"
            aria-label="订阅与提醒"
            className={'icon bell' + (hasAlerts ? ' unread' : '')}
            onClick={() => alerts(null)}
          >
            <Bell size={19} />
          </button>
          <button className="plan" onClick={() => alerts(null)}>
            {a.pass ? '订阅版' : '免费版'}
          </button>
        </div>
      </header>
      <main className="bound">
        {a.error && (
          <p className="loss" role="alert">
            {a.error}
          </p>
        )}
        {opened ? (
          <div className="heading split">
            <button
              className="back"
              onClick={() => {
                if (history.state?.oddsDetail) history.back()
                else open(null)
              }}
            >
              <ArrowLeft size={18} />
              {tab === 'stars' ? '我的收藏' : boardTitle}　/　{isAgent ? 'Agent' : '钱包'}详情
            </button>
            <span className="muted">
              {labels[windowName]} · {isAgent ? 'Olas' : 'Polymarket'}
            </span>
          </div>
        ) : (
          <div className="heading split">
            <div className="inline">
              <h1>{main ? boardTitle : tab === 'books' ? '我的跟单' : '我的收藏'}</h1>
              {main && (
                <>
                  <span className="source-label">Polymarket</span>
                  {isAgent && <span className="badge">Olas · Polystrat</span>}
                </>
              )}
              {!main && <span className="badge">{tab === 'books' ? '模拟账户' : '仅本机'}</span>}
            </div>
            {main ? (
              <div className="inline">
                <button className="icon" aria-label="刷新榜单" onClick={() => load(reload + 1)}>
                  <RefreshCw size={16} />
                </button>
                <button className="help" onClick={() => modal('rules')}>
                  <HelpCircle size={16} />
                  排名规则
                </button>
              </div>
            ) : (
              <button className="primary" onClick={() => go('wallet')}>
                + 添加跟单
              </button>
            )}
          </div>
        )}
        {opened || main ? (
          <div className="layout">
            {opened ? (
              <Detail
                key={key(opened)}
                t={opened}
                row={row}
                a={a}
                view={view}
                show={show}
                rules={config[source]}
                period={windowName}
                alert={() => alerts(opened)}
              />
            ) : (
              <Ranking
                a={a}
                data={data}
                failed={failed}
                selected={row}
                source={source}
                period={windowName}
                metric={metric}
                rows={rows}
                filters={filters}
                page={n}
                paginate={(v) => {
                  pick('')
                  paginate(v)
                }}
                setPeriod={(v) => {
                  reset()
                  period({ ...periods, [source]: v })
                }}
                sort={(v) => {
                  reset()
                  sort(v)
                }}
                filter={(v) => {
                  reset()
                  filter(v)
                }}
                detail={(t) => inspect(t)}
                choose={(t) => {
                  pick(t.address)
                  if (window.matchMedia('(max-width: 980px)').matches) modal('setup')
                  else document.querySelector<HTMLInputElement>('.rail input')?.focus()
                }}
                retry={() => load(reload + 1)}
              />
            )}
            <div className="rail">
              {form ?? <div className="panel empty">选择钱包或 Agent 后，可在此回放或模拟跟单。</div>}
            </div>
          </div>
        ) : tab === 'books' ? (
          <Portfolio
            a={a}
            current={active}
            select={select}
            home={() => go('wallet')}
            configure={(b) => {
              edit(b)
              modal('adjust')
            }}
          />
        ) : (
          <div className="panel saved">
            {!a.saved.stars.length && (
              <div className="empty">点击榜单名称旁的星标，收藏钱包或 Agent。</div>
            )}
            {a.saved.stars.map((t) => (
              <div className="split" key={key(t)}>
                <button onClick={() => inspect(t)}>
                  <Identity t={t} />
                </button>
                <div className="inline">
                  <span className="badge">{t.source === 'agent' ? 'Agent' : '钱包'}</span>
                  <StarButton t={t} a={a} />
                  <button className="quick" onClick={() => inspect(t, 'replay')}>
                    回放
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
        {published && (
          <p className="hint public-note">
            仅供公开查询和模拟。钱包安全告警尚未解除，请勿连接钱包、签名或转账。遇到警告请退出。
          </p>
        )}
        <footer>
          <ShieldCheck size={15} />
          仅使用公开数据和虚拟资金 · 无需连接钱包
          {published && (
            <Link prefetch={false} href="/markets/" className="link">
              旧市场
            </Link>
          )}
          {published && (
            <Link prefetch={false} href="/docs/" className="link">
              接入指南
            </Link>
          )}
        </footer>
      </main>
      {opened && (
        <div className="sticky-action">
          <button className="primary" onClick={() => modal('setup')}>
            模拟跟单
          </button>
        </div>
      )}
      {dialog === 'setup' && (
        <Modal title="设置模拟跟单" close={() => modal(null)}>
          {form}
        </Modal>
      )}
      {dialog === 'alerts' && <AlertPanel target={notify} a={a} close={() => modal(null)} />}
      {dialog === 'adjust' && editing && (
        <Adjust
          b={editing}
          close={() => modal(null)}
          save={(rules) => {
            const until = now()
            if (
              a.save((s) => ({
                ...s,
                books: s.books.map((b) =>
                  b.started === editing.started && key(b.target) === key(editing.target)
                    ? { ...b, revisions: [...(b.revisions ?? []), { until, rules: b.rules }], rules }
                    : b,
                ),
              }))
            )
              modal(null)
          }}
        />
      )}
      {dialog === 'rules' && (
        <Modal title="排名规则" close={() => modal(null)}>
          {isAgent ? (
            <>
              <p>
                仅收录 Olas Predict 的 Polystrat
                实例。按所选窗口内结算市场的盈亏或收益率排序。收益率的分母包括买入成本和模型调用费用。
              </p>
              <p>
                买入笔数按结算市场归集，准确率统计口径不同。最多取收益额榜前 100 名，不代表所有自动策略。
              </p>
              <a
                href="https://predict.olas.network/leaderboard?agentType=polystrat"
                rel="noreferrer"
                target="_blank"
                className="link"
              >
                查看 Olas 数据源 ↗
              </a>
            </>
          ) : (
            <>
              <p>
                从 Polymarket 当前周期盈利榜前 21 名选取公开交易地址。收益额为平台
                PnL，走势为累计已实现盈亏。盈利占比按盈利头寸占所有平仓头寸的比例计算。
              </p>
              <p>
                平仓收益率估算为已实现盈亏合计除以对应买入成本。仅在样本范围内重排，成本缺失、分页未读完或无平仓时不参与收益率排名。
              </p>
              <p>地址可能包含人工和多策略交易。点击名称查看逐笔记录，在详情中可订阅新操作提醒。</p>
            </>
          )}
          <small>各来源单独排名。历史表现不能保证未来收益。</small>
        </Modal>
      )}
    </div>
  )
}
function Adjust({ b, save, close }: { b: Book; save: (r: Rules) => void; close: () => void }) {
  const [r, change] = useState(b.rules)
  return (
    <Modal title="调整模拟参数" close={close}>
      <Identity t={b.target} />
      <p>新参数只用于保存后的新成交。原有模拟本金和成交记录不变。</p>
      <select
        className="field"
        aria-label="跟单方式"
        value={r.mode}
        onChange={(e) => change({ ...r, mode: e.target.value === 'fixed' ? 'fixed' : 'ratio' })}
      >
        <option value="fixed">固定金额</option>
        <option value="ratio">按比例</option>
      </select>
      <label>
        {r.mode === 'fixed' ? '每笔买入 (USD)' : '跟随比例 (%)'}
        <input
          type="number"
          className="field"
          value={r.value || ''}
          onChange={(e) => change({ ...r, value: Number(e.target.value) })}
        />
      </label>
      {r.mode === 'ratio' && (
        <label>
          单笔上限 (USD)
          <input
            type="number"
            className="field"
            value={r.cap || ''}
            onChange={(e) => change({ ...r, cap: Number(e.target.value) })}
          />
        </label>
      )}
      <label>
        <input type="checkbox" checked={r.sync} onChange={() => change({ ...r, sync: !r.sync })} />{' '}
        同步卖出
      </label>
      <button
        disabled={!valid(r)}
        className="primary"
        onClick={() => save(r.mode === 'fixed' ? { ...r, cap: r.value } : r)}
      >
        保存调整
      </button>
    </Modal>
  )
}
