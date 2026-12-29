'use client'
import { Login } from '@/features/auth/login'
import { useCloud } from '@/features/auth/use-cloud'
import { Unified, Legacy } from '@/features/portfolio/cloud'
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
  X,
} from 'lucide-react'
import { type Target, type Source, key, defaults, type Rules, windows } from '@/types/model'
import { type Book, valid } from '@/features/copy-trading/simulation'
import { Mark } from '@/components/art'
import { Form, Modal, Identity, StarButton } from '@/components/bits'
import { filterRows, Ranking, clear, type Metric } from '@/features/leaderboard/board'
import { useAccounts, useBoard, now } from '@/features/dashboard/data'
import { useVerification } from './verification'
import { useOrderPreview } from './order-preview'
import { publicView } from '@/features/reconciliation/public-view'
import { Detail, type View } from '@/features/trading/detail'
import { Portfolio, AlertPanel } from '@/features/portfolio/portfolio'
import '@/features/dashboard/discover.css'

const tabs = [
  ['wallet', '钱包榜', ChartNoAxesColumnIncreasing],
  ['agent', 'Agent 榜', Bot],
  ['books', '我的跟单', Layers],
  ['stars', '我的收藏', Star],
] as const
type Tab = (typeof tabs)[number][0]
type Overlay = 'rules' | 'alerts' | 'setup' | 'adjust' | null
const simple = (r: Target): Target => ({ source: r.source, address: r.address, name: r.name })
export function Discover() {
  const cloud = useCloud()
  const [tab, setTab] = useState<Tab>('wallet')
  const [dark, theme] = useState(false)
  // Never carry open dialogs, draft trade amounts or subscription credentials
  // from one authenticated session into another.
  return (
    <Dashboard
      key={cloud.profile?.sessionId ?? 'guest'}
      cloud={cloud}
      tab={tab}
      setTab={setTab}
      dark={dark}
      theme={theme}
    />
  )
}
function Dashboard({
  cloud,
  tab,
  setTab,
  dark,
  theme,
}: {
  cloud: ReturnType<typeof useCloud>
  tab: Tab
  setTab: (tab: Tab) => void
  dark: boolean
  theme: (dark: boolean) => void
}) {
  const a = useAccounts(cloud)
  const [reload, load] = useState(0)
  const [periods, period] = useState({ wallet: 'month', agent: '30d' })
  const [metric, sort] = useState<Metric>('pnl')
  const [filters, filter] = useState(clear)
  const [q, search] = useState('')
  const [page, paginate] = useState(1)
  const [pin, pick] = useState<Target>()
  const [opened, open] = useState<Target | null>(null)
  const [view, show] = useState<View>('activity')
  const [dialog, modal] = useState<Overlay>(null)
  const [notify, alertFor] = useState<Target | null>(null)
  const [active, select] = useState('')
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
  const [official, preferOfficial] = useState(false)
  const enabled = main || !!opened
  const snapshot = useVerification(enabled && !isAgent, reload, windowName)
  const verification = snapshot ?? { status: 'PENDING' as const }
  const verified = official ? undefined : publicView(verification)
  const legacy = useBoard(source, windowName, reload, enabled && !verified && (!!snapshot || official))
  const data = verified ?? legacy.data
  const failed = !verified && legacy.failed
  const retrySeconds = verified ? undefined : legacy.retry
  const rows = filterRows(data, metric, filters, q)
  const n = Math.min(page, Math.max(1, Math.ceil(rows.length / 7)))
  const slice = rows.slice((n - 1) * 7, n * 7)
  const row = opened
    ? (rows.find((x) => x.address === opened.address) ??
      data?.rows.find((x) => x.address === opened.address) ??
      data?.profitRows?.find((x) => x.address === opened.address))
    : pin
      ? rows.find((x) => key(x) === key(pin))
      : slice[0]
  // A refresh can reorder or remove the selected row while a plan is open.
  // Keep just its identity, never a previous snapshot's ranking or proof.
  const current = opened ?? pin ?? row
  function go(next: Tab) {
    setTab(next)
    open(null)
    modal(null)
    search('')
    paginate(1)
    pick(undefined)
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
    if (main) pick(simple(t))
    open(simple(t))
    show(v)
    modal(null)
    window.scrollTo(0, 0)
  }
  function reset() {
    pick(undefined)
    paginate(1)
  }
  function alerts(t: Target | null) {
    alertFor(t)
    modal('alerts')
  }
  function start(t: Target) {
    if (a.cloud.hosted) {
      const enter = () => {
        select(key(t))
        go('books')
      }
      if (a.cloud.data?.account.plans.some((p) => key(p.target) === key(t))) enter()
      else if (!a.cloud.data) {
        modal(null)
        a.cloud.setLogin(true)
      } else
        void a.cloud.command({ action: 'follow', target: simple(t), rules: currentRules }).then((ok) => {
          if (ok) enter()
        })
      return
    }
    const id = key(t),
      at = now(),
      rules = config[t.source]
    if (!a.saved.books.some((b) => key(b.target) === id)) {
      if (!valid(rules)) return
      const newBook: Book = {
        ...(t.source === 'wallet' && { signalVersion: 'orders-v1' as const }),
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
  const account = a.cloud.data?.account
  const existing =
    current &&
    (account?.plans.find((p) => key(p.target) === key(current)) ??
      a.saved.books.find((b) => key(b.target) === key(current)))
  const preview = useOrderPreview(
    (main || opened) && !existing && current?.source === 'wallet' ? current.address : undefined,
  )
  const chosen = config[source]
  const currentRules = a.cloud.hosted
    ? {
        ...chosen,
        capital: account?.capital ? account.capital / 1000000 : chosen.capital,
        stop: chosen.stop ?? 0,
        take: chosen.take ?? 0,
        limit: account?.limit ? account.limit / 1000000 : (chosen.limit ?? Math.min(200, chosen.capital)),
      }
    : chosen
  const form = current ? (
    <Form
      t={current}
      rules={currentRules}
      hosted={a.cloud.hosted}
      disabled={a.cloud.busy}
      locked={!!account?.capital}
      change={(v) => {
        if (!opened && !pin) pick(simple(current))
        if (!existing && current.source === 'wallet' && !preview.checking && !preview.message)
          preview.check(current.address)
        change({ ...config, [source]: v.mode === 'fixed' ? { ...v, cap: v.value } : v })
      }}
      inspect={opened ? undefined : () => inspect(current)}
      existing={!!existing}
      signalVersion={existing?.signalVersion}
      orderPreview={{
        ...preview,
        check: () => {
          if (!opened && !pin) pick(simple(current))
          preview.check(current.address)
        },
      }}
      loginRequired={a.cloud.hosted && !a.cloud.data}
      start={() => start(current)}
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
          <button className="plan account-entry" onClick={() => a.cloud.setLogin(true)}>
            {a.cloud.data ? '我的账户' : '登录 / 注册'}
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
              {!main && (
                <span className="badge">
                  {tab === 'books' ? '模拟账户' : a.cloud.hosted ? '账户同步' : '仅本机'}
                </span>
              )}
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
                referenceProof={
                  !verified && !isAgent
                    ? data?.rows.find((r) => r.address === opened.address)?.proof
                    : undefined
                }
                verifiedStart={
                  verified && verification.status === 'VERIFIED' ? verification.frame.start : undefined
                }
                end={Math.floor((metric === 'roi' ? row?.proof?.cutoff : undefined) ?? data?.at ?? 0)}
                key={key(opened)}
                t={opened}
                row={row}
                a={a}
                view={view}
                show={show}
                period={windowName}
                alert={() => alerts(opened)}
              />
            ) : (
              <Ranking
                verification={verification}
                reference={(on) => {
                  reset()
                  filter(clear)
                  preferOfficial(on)
                }}
                a={a}
                data={data}
                failed={failed}
                retrySeconds={retrySeconds}
                selected={row}
                source={source}
                period={windowName}
                metric={metric}
                rows={rows}
                filters={filters}
                page={n}
                paginate={(v) => {
                  pick(undefined)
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
                detail={inspect}
                selectRow={(t) => pick(simple(t))}
                choose={(t) => {
                  pick(simple(t))
                  if (t.source === 'wallet') preview.check(t.address)
                  if (window.matchMedia('(max-width: 980px)').matches) modal('setup')
                  else document.querySelector<HTMLInputElement>('.rail input')?.focus()
                }}
                retry={() => load(reload + 1)}
              />
            )}
            <div className="rail">
              {form ?? <div className="panel empty">选择钱包或 Agent 后，可在此模拟跟单。</div>}
            </div>
          </div>
        ) : tab === 'books' ? (
          a.cloud.hosted ? (
            <Unified a={a} home={() => go('wallet')} />
          ) : (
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
          )
        ) : (
          <div className="panel saved">
            {a.cloud.hosted && !a.cloud.data ? (
              <div className="empty">
                <button className="primary" onClick={() => a.cloud.setLogin(true)}>
                  登录后查看收藏
                </button>
              </div>
            ) : (
              !a.saved.stars.length && (
                <div className="empty">点击榜单名称旁的星标，收藏钱包或 Agent。</div>
              )
            )}
            {a.cloud.hosted && <Legacy a={a} />}
            {a.saved.stars.map((t) => (
              <div className="split" key={key(t)}>
                <button onClick={() => inspect(t)}>
                  <Identity t={t} />
                </button>
                <div className="inline">
                  <span className="badge">{t.source === 'agent' ? 'Agent' : '钱包'}</span>
                  <StarButton t={t} a={a} />
                  <button className="quick" onClick={() => inspect(t)}>
                    操作详细
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </main>
      {opened && (
        <div className="sticky-action">
          <button
            className="primary"
            onClick={() => {
              if (opened.source === 'wallet' && !existing) preview.check(opened.address)
              modal('setup')
            }}
          >
            模拟跟单
          </button>
        </div>
      )}
      {a.cloud.login && <Login cloud={a.cloud} />}
      {dialog === 'setup' && (
        <Modal title="设置模拟跟单" close={() => modal(null)}>
          {form}
          {a.cloud.error && <p className="loss">{a.cloud.error}</p>}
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
                可信榜按独立核算的账户经济净收益和买入成交额收益率分别排名。净收益扣除外部资产净流入，包含非交易收入。每期目标至少
                1,000 个候选，每榜最多展示 100 个通过核验的钱包。未完成核验时单独展示官方参考。
              </p>
              <p>
                官方参考的收益额取自 Polymarket
                榜单。日、周、月榜按扣除资金流影响后的权益变化计分，包含持仓价格变化。全部周期仅计已实现盈亏。
              </p>
              <p>
                参考收益率由本站用账户曲线和公开买入额计算，曲线可能合并多个钱包，两榜截止时间和范围可能不同。收益率榜的周期收益额为期末累计已实现盈亏与浮盈亏之和，减去期初同一数值。24
                小时、7 天和 30 天取整点，全部周期取 UTC 零点的日线，期初按零计算。
              </p>
              <p>
                收益率为周期收益额除以同一时间窗内公开买入成交额之和，不含起点，含截止时刻。逐笔核对正反两次查询。没有买入、分页不全、金额或归属无法核对的钱包不参与收益率排名。分子可能含期初已持仓的盈亏，不能视为本金回报率。
              </p>
              <p>
                盈利占比取生成快照时可见的已结束头寸，其中包括已平仓和已结算仍持有的头寸。头寸后续变化可能影响这个比例。地址可能包含人工和多策略交易。
              </p>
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
