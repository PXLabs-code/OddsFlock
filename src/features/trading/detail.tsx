import { usePeriod } from './use-period'
import { VerifiedOperations } from './verified-operations'
import { exactMoney } from '@/features/reconciliation/public-view'
import { periodStart } from './period-activity'
import { lineKey } from './observations'
import { useState, useEffect, useMemo } from 'react'
import { ArrowUpRight, ChevronDown, Copy, RefreshCw, Layers, Play, Pause } from 'lucide-react'
import {
  type Target,
  type Fill,
  type Row,
  type WalletPosition,
  isOpen,
  unit,
  windows,
} from '@/types/model'
import {
  tradeLines,
  sortedLines,
  type TradeLine,
  type Settlement,
  type TradeSort,
} from '@/features/trading/trade-results'
import { type Result } from '@/features/copy-trading/simulation'
import { type Accounts, read, useHistory } from '@/features/dashboard/data'
import {
  Gain,
  Stats,
  micro,
  price,
  qty,
  time,
  localStamp,
  Portrait,
  name,
  short,
  StarButton,
} from '@/components/bits'

const reviewLabels: Record<string, string> = {
  CONCENTRATED_EVENT: '单一事件占损益绝对额至少九成',
  CONCENTRATED_TRADE: '单笔成交占交易额至少九成',
  MATERIAL_POSITION_IN: '转入仓位价值较大',
  LOSS_TRANSFERRED_OUT: '转出时仓位有亏损',
  MANY_SOURCES: '收到至少三个地址的仓位',
  RECIPROCAL_TRANSFERS: '有往返仓位转移',
  REWARD_HEAVY: '非交易收入占比较高',
  TINY_DENOMINATOR: '买入成交额过小，未参与收益率排名',
  IDENTICAL_API_OBSERVATIONS: '存在相同特征的公开成交',
  TX_AGGREGATE_ONLY: '部分交易只能核对合计，不能用于逐笔跟单',
  STALE_PRICE: '单项行情陈旧',
  THIN_LIQUIDITY: '盘口深度不足',
  UNRELIABLE_SPREAD: '买卖价差异常',
}
function tradeTime(at: number) {
  const iso = new Date(at * 1000).toISOString()
  const { date, clock } = localStamp(at)
  return (
    <time
      dateTime={iso}
      title={date + ' ' + clock + ' · ' + Intl.DateTimeFormat().resolvedOptions().timeZone}
    >
      <span>{date}</span> <span>{clock}</span>
    </time>
  )
}
function Market({ f }: { f: Pick<Fill, 'eventSlug' | 'marketSlug' | 'title'> }) {
  const { eventSlug, marketSlug, title } = f
  if (!eventSlug) return <b>{title}</b>
  const path = eventSlug + (marketSlug && marketSlug !== eventSlug ? '/' + marketSlug : '')
  return (
    <b>
      <a
        className="market-link"
        href={'https://polymarket.com/event/' + path}
        title="在 Polymarket 查看市场或结算结果"
        target="_blank"
        rel="noreferrer"
      >
        {title}
      </a>
    </b>
  )
}

function quantity(n: number) {
  return n.toLocaleString('en-US', { maximumFractionDigits: Math.abs(n) < 0.01 ? 6 : 2 })
}
function Outcome({ line }: { line: TradeLine }) {
  const { pnl, roi, missing } = line
  return (
    <div className="trade-result">
      {pnl === null ? (
        <small>{missing ? '暂无法核算' : '待估值'}</small>
      ) : (
        <>
          <Gain value={pnl / unit} />/
          <wbr />
          <Gain rate value={roi} d={roi !== null && Number.isInteger(roi * 100) ? 0 : 2} />
        </>
      )}
    </div>
  )
}

function TradeTable({
  lines,
  grouped = false,
  history = false,
}: {
  lines: TradeLine[]
  grouped?: boolean
  history?: boolean
}) {
  return (
    <div className="scroll">
      <table className={grouped ? 'legs' : 'trades'}>
        <thead>
          <tr>
            <th>时间 (本地)</th>
            {!grouped && <th>预测事件</th>}
            <th>操作 · 方向</th>
            <th>成交价</th>
            <th>份额</th>
            <th>成交额</th>
            {!history && <th>盈亏 / 收益率</th>}
            <th>凭证</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line) => {
            const f = line.fill
            return (
              <tr key={lineKey(f)} className={history ? 'operation' : undefined}>
                <td>{tradeTime(f.at)}</td>
                {!grouped && (
                  <td className="prediction">
                    <Market f={f} />
                    {!history && (
                      <small>
                        {f.payout !== null ? '已结算' : f.live || f.mark !== null ? '未结算' : '状态未知'}
                      </small>
                    )}
                  </td>
                )}
                <td className="side">
                  <span className={f.side === 'BUY' ? 'yes' : 'no'}>
                    {line.action} · {f.outcome}
                  </span>
                </td>
                <td data-label="成交价">{price(f.price)}</td>
                <td data-label="份额" title={qty(f.size)}>
                  {quantity(f.size / unit)}
                </td>
                <td data-label="成交额" title={micro(f.reportedAmount ?? f.amount, 6)}>
                  {micro(f.reportedAmount ?? f.amount, (f.reportedAmount ?? f.amount) < 10000 ? 6 : 2)}
                  {f.estimatedAmount && <small>按价量估算</small>}
                  {f.ambiguous && <small>相同记录，笔数待核</small>}
                </td>
                {!history && (
                  <td className="returns" data-label="盈亏 / 收益率">
                    <Outcome line={line} />
                  </td>
                )}
                <td className="proof">
                  <a
                    target="_blank"
                    rel="noreferrer"
                    title="查看链上交易"
                    href={'https://polygonscan.com/tx/' + f.hash}
                  >
                    交易 <ArrowUpRight size={14} />
                  </a>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function TradeGroup({ rows, first }: { rows: Fill[]; first: boolean }) {
  const latest = rows[0]
  let reliable = true
  let balance = 0,
    cost = 0,
    proceeds = 0
  for (const f of rows) {
    if (f.opening) continue
    const buy = f.side === 'BUY'
    if (buy) cost += f.amount
    else proceeds += f.amount
    balance += buy ? f.size : -f.size
    if (f.ambiguous || f.unverified || ![cost, proceeds, balance].every(Number.isSafeInteger))
      reliable = false
  }
  return (
    <details className="group" open={first}>
      <summary>
        <Layers size={20} />
        <Market f={latest} />
        <span className={latest.outcome.toLowerCase() === 'no' ? 'no' : 'yes'}>{latest.outcome}</span>
        <small>
          {rows.filter((f) => !f.opening).length} 笔{latest.payout !== null ? ' · 已结算' : ''}
        </small>
        <ChevronDown size={17} />
      </summary>
      <TradeTable grouped lines={tradeLines(rows)} />
      <div className="subtotal">
        {!reliable ? (
          <span>存在待核记录，暂不汇总金额和份额</span>
        ) : (
          <>
            <span>买入 {micro(cost, 3)}</span>
            <span>卖出 {micro(proceeds, 3)}</span>
            <span>份额净变化 {qty(balance)}</span>
          </>
        )}
        {reliable && latest.payout === null && latest.mark !== null && balance > 0 && (
          <span>参考价 {price(latest.mark)}</span>
        )}
        {latest.payout !== null && <span>每份结算 {price(latest.payout)}</span>}
      </div>
    </details>
  )
}
export function Ledger({ result }: { result: Result }) {
  const [view, show] = useState(0)
  const { profit, equity, positions, settlements, entries } = result
  const filled = entries.filter((e) => !e.skip).length
  return (
    <>
      <div className="numbers tint">
        <div>
          现金余额
          <strong>{micro(result.cash)}</strong>
        </div>
        <div>
          模拟资产
          <strong>{equity === null ? '待估值' : micro(equity)}</strong>
        </div>
        <div>
          {profit === null ? '已实现盈亏' : '模拟盈亏'}
          <Gain value={(profit ?? result.realized) / unit} />
        </div>
        <div>
          跟单成功
          <strong>
            {filled} / {entries.length}
          </strong>
        </div>
      </div>
      {positions.length > 0 && (
        <p className="hint">
          {profit === null ? '部分持仓暂无可靠估价，总收益未知。' : '未平仓部分按公开参考价估值。'}{' '}
          已实现盈亏 {micro(result.realized)}
        </p>
      )}
      <div className="segments ledger-tabs">
        {['跟单明细', '模拟持仓', '已结算'].map((x, i) => (
          <button key={x} aria-pressed={view === i} onClick={() => show(i)}>
            {x}
          </button>
        ))}
      </div>
      {view === 0 && entries.length > 0 && (
        <div className="scroll">
          <table className="journal">
            <thead>
              <tr>
                {['时间 (本地)', '预测事件', '操作', '原单成交', '模拟成交', '结果'].map((s) => (
                  <th key={s}>{s}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.fill.id}>
                  <td>{tradeTime(e.fill.at)}</td>
                  <td>{e.fill.title}</td>
                  <td>
                    {e.fill.side === 'BUY' ? '买入' : '卖出'} · {e.fill.outcome}
                  </td>
                  <td>
                    {price(e.fill.price)}
                    <small>{micro(e.fill.amount, 3)}</small>
                  </td>
                  <td>
                    {e.skip ? '—' : micro(e.amount, 3)}
                    {!e.skip && (
                      <small>
                        {qty(e.size)} 份{e.fill.execution && ' · ' + price(e.fill.execution.price)}
                      </small>
                    )}
                  </td>
                  <td>
                    {e.skip ? (
                      <small className="loss">跳过 · {e.skip}</small>
                    ) : (
                      <>
                        <span className="yes">已跟单</span>
                        {e.fill.side === 'SELL' && <small>盈亏 {micro(e.realized, 3)}</small>}
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {view === 1 &&
        positions.map((h) => (
          <div className="holding" key={h.token}>
            <b>
              {h.last.title} · {h.last.outcome}
            </b>
            <span>{qty(h.size)} 份</span>
            <span>成本 {micro(h.basis, 3)}</span>
            <span>参考价 {h.last.mark === null ? '未知' : price(h.last.mark)}</span>
          </div>
        ))}
      {view === 2 &&
        settlements.map(({ holding: h, value, gain }) => (
          <div className="holding" key={h.token}>
            <b>
              {h.last.title} · {h.last.outcome}
            </b>
            <span>成本 {micro(h.basis, 3)}</span>
            <span>结算 {micro(value, 3)}</span>
            <Gain value={gain / unit} d={3} />
          </div>
        ))}
      {![entries, positions, settlements][view].length && (
        <div className="empty">{view ? '暂无记录' : '等待下一笔新交易，仅记录开启后的成交。'}</div>
      )}
    </>
  )
}
function Timeline({ rows, sort, ascending }: { rows: TradeLine[]; sort: TradeSort; ascending: boolean }) {
  const [step, seek] = useState(rows.length)
  const [playing, play] = useState(false)
  useEffect(() => {
    if (!playing) return
    const timer = setTimeout(() => {
      seek(step + 1)
      if (step + 1 >= rows.length) play(false)
    }, 850)
    return () => clearTimeout(timer)
  }, [playing, step, rows.length])
  if (!rows.length) return <p className="empty">暂无匹配的成交</p>
  return (
    <>
      {rows.length > 1 && (
        <div className="playback inline">
          <button
            className="link"
            onClick={() => {
              if (step === rows.length) seek(0)
              play(!playing)
            }}
          >
            {playing ? <Pause size={15} /> : <Play size={15} />}
            {playing ? '暂停' : '逐笔播放'}
          </button>
          <input
            type="range"
            aria-label="历史操作进度"
            min="0"
            max={rows.length}
            value={step}
            onChange={(e) => {
              play(false)
              seek(Number(e.target.value))
            }}
          />
          <small>
            {step} / {rows.length}
          </small>
        </div>
      )}
      <TradeTable
        history
        lines={rows
          .slice(rows.length - step)
          .sort((a, b) => {
            const x = sort === 'time' ? a.fill.at : a[sort],
              y = sort === 'time' ? b.fill.at : b[sort]
            if (x === null || y === null) return Number(x === null) - Number(y === null)
            return (ascending ? 1 : -1) * (x - y)
          })
          .map((line) => ({ ...line, action: line.fill.side === 'BUY' ? '买入' : '卖出' }))}
      />
    </>
  )
}
type PositionSort = 'size' | 'title' | 'valueMicro' | 'pnlMicro' | 'at'
type Holding = Pick<WalletPosition, 'title' | 'outcome' | 'size' | 'marketSlug' | 'slug'> &
  Partial<Pick<WalletPosition, 'valueMicro' | 'pnlMicro'>> & { at?: number }
function orderHoldings<T extends Holding>(rows: T[], sort: PositionSort, ascending: boolean) {
  return [...rows].sort((a, b) => {
    const x = a[sort],
      y = b[sort]
    if (x == null || y == null) return Number(x == null) - Number(y == null)
    return (ascending ? 1 : -1) * (typeof x === 'string' ? x.localeCompare(String(y)) : x - Number(y))
  })
}
function HoldingList({
  title,
  rows,
  estimated = false,
}: {
  title: string
  rows: Holding[]
  estimated?: boolean
}) {
  return (
    <>
      <h3 className="position-heading">
        {title} · {rows.length}
      </h3>
      <div className="scroll">
        <table className="positions">
          <thead>
            <tr>
              <th>预测事件</th>
              <th>方向</th>
              <th>份额</th>
              {estimated ? (
                <th>最近交易 (本地)</th>
              ) : (
                <>
                  <th>市值</th>
                  <th>盈亏</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((p, i) => (
              <tr className="position-row" key={i}>
                <td className="prediction">
                  <Market
                    f={{ title: p.title, eventSlug: p.slug ?? undefined, marketSlug: p.marketSlug }}
                  />
                </td>
                <td data-label="方向">
                  <span className={p.outcome.toLowerCase() === 'no' ? 'no' : 'yes'}>{p.outcome}</span>
                </td>
                <td data-label="份额" title={String(p.size)}>
                  {quantity(p.size)}
                </td>
                {estimated ? (
                  <td data-label="最近交易">{p.at ? tradeTime(p.at) : '—'}</td>
                ) : (
                  <>
                    <td
                      data-label="市值"
                      title={p.valueMicro == null ? undefined : micro(p.valueMicro, 6)}
                    >
                      {p.valueMicro == null ? '—' : micro(p.valueMicro)}
                    </td>
                    <td data-label="盈亏">
                      <Gain value={p.pnlMicro == null ? null : p.pnlMicro / unit} />
                    </td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length && <p className="hint">暂无{title}</p>}
    </>
  )
}
function Current({
  t,
  period,
  matches,
  status,
  sort,
  ascending,
}: {
  t: Target
  period: string
  matches: (title: string) => boolean
  status: string
  sort: PositionSort
  ascending: boolean
}) {
  const [positions, set] = useState<WalletPosition[] | null>()
  useEffect(() => {
    const c = new AbortController()
    void read<WalletPosition[] | null>(
      { action: 'positions', source: 'wallet', address: t.address, window: period },
      c.signal,
    )
      .then((rows) => {
        if (!c.signal.aborted) set(rows)
      })
      .catch(() => {
        if (!c.signal.aborted) set(null)
      })
    return () => c.abort()
  }, [t.address, period])
  if (!positions?.length)
    return (
      <p className="empty">
        {positions === null ? '持仓暂不可用' : positions ? '暂无公开持仓' : '读取中…'}
      </p>
    )
  const filtered = orderHoldings(
    positions.filter((p) => matches(p.title)),
    sort,
    ascending,
  )
  const active = filtered.filter(isOpen)
  const settled = filtered.filter((p) => !isOpen(p))

  return (
    <>
      {positions.length === 250 && <p className="hint">仅展示前 250 项持仓。</p>}
      {status !== 'settled' && <HoldingList title="未平仓" rows={active} />}
      {(status === 'settled' || (status === 'all' && settled.length > 0)) && (
        <HoldingList title="已结算 · 仍持有份额" rows={settled} />
      )}
    </>
  )
}

export type View = 'activity' | 'positions' | 'replay'
export function Detail({
  referenceProof,
  verifiedStart,
  end,
  t,
  row,
  view,
  show,
  period,
  a,
  alert,
}: {
  referenceProof?: Row['proof']
  verifiedStart?: number
  t: Target
  end: number
  row?: Row
  view: View
  show: (v: View) => void
  period: string
  a: Accounts
  alert: () => void
}) {
  const evidence = row?.audit
  const reference = referenceProof ?? row?.proof
  const [copied, copy] = useState('')
  const [revision, reload] = useState(0)
  const [filter, choose] = useState('')
  const [status, setStatus] = useState<Settlement | 'unknown'>('all')
  const [positionSort, setPositionSort] = useState<PositionSort>('size')
  const [sort, setSort] = useState<TradeSort>('time')
  const [ascending, setAscending] = useState(false)
  const [grouped, setGrouped] = useState(false)
  const scoped = view === 'activity'
  const [publicId, showPublic] = useState('')
  const indexed = scoped && evidence && verifiedStart !== undefined && publicId !== evidence.auditId
  const history = useHistory(t, !scoped && (view === 'replay' || t.source === 'agent'))
  const periodData = usePeriod(
    t,
    period,
    end,
    scoped && !indexed,
    sort !== 'time' || ascending || grouped || status !== 'all' || !!filter.trim(),
  )
  const { page, busy, failed, more, refresh } = scoped ? periodData : history
  const [limit, setLimit] = useState(100)
  const query = filter.trim().toLowerCase()
  const matches = (title: string) => title.toLowerCase().includes(query)
  const { groups, displayed, lines } = useMemo(() => {
    const byToken = new Map<string, Fill[]>()
    for (const f of page?.rows ?? []) {
      if (!byToken.has(f.token)) byToken.set(f.token, [])
      byToken.get(f.token)!.push(f)
    }
    const groups = [...byToken.values()].filter((items) => items[0].title.toLowerCase().includes(query))
    const displayed = groups.filter(
      (g) =>
        status === 'all' ||
        (status === 'settled'
          ? g[0].payout !== null
          : g[0].payout === null && (g[0].live || g[0].mark !== null)),
    )
    const lines = scoped && !grouped ? sortedLines(displayed, sort, ascending) : []
    return { groups, displayed, lines }
  }, [page, query, status, sort, ascending, scoped, grouped])
  const labels: Record<string, string> = windows[t.source]
  return (
    <div className="column">
      <div className="panel profile">
        <div className="profile-head">
          <Portrait t={t} size={65} />
          <div>
            <h2>
              {name(t)} <StarButton t={t} a={a} />
            </h2>
            <button
              className="inline muted"
              title={t.address}
              onClick={() =>
                navigator.clipboard
                  .writeText(t.address)
                  .then(() => copy('已复制'))
                  .catch(() => copy(t.address))
              }
            >
              {short(t.address)} <Copy size={14} /> {copied}
            </button>
          </div>
          <div className="profile-side">
            {t.source === 'wallet' ? (
              <button className="outline" onClick={alert}>
                操作提醒
              </button>
            ) : (
              <span className="badge">Olas · Polystrat</span>
            )}
            {page?.rows[0] && <small>最近交易 {time(page.rows[0].at)} 本地时间</small>}
          </div>
        </div>
        {row && <Stats row={row} period={labels[period]} />}
        {evidence && verifiedStart !== undefined && (
          <details className="hint">
            <summary>已独立验证 · 账户经济净收益 {exactMoney(evidence.economic)} · 核算明细</summary>
            <p>
              {verifiedStart ? time(verifiedStart) + ' 之后' : '全部历史'}，截至 {time(end)}，复核于{' '}
              {time(evidence.checked)} 本地时间。
            </p>
            <p>
              期内已实现及转移调整 {exactMoney(evidence.realized)}，未实现变化{' '}
              {exactMoney(evidence.change)}，手续费和其他交易成本 {exactMoney(evidence.costs)}，费用返还{' '}
              {exactMoney(evidence.rebates)}，纯交易收益 {exactMoney(evidence.trading)}。
            </p>
            <p>
              流动性奖励 {exactMoney(evidence.liquidity)}，推荐奖励 {exactMoney(evidence.referral)}，利息{' '}
              {exactMoney(evidence.interest)}，空投及其他收入 {exactMoney(evidence.other)}。
            </p>
            <p>
              外部现金流入 {exactMoney(evidence.cashIn)}，流出 {exactMoney(evidence.cashOut)}。仓位转移{' '}
              {evidence.transfers} 次，外部转入价值 {exactMoney(evidence.assetIn)}，转出价值{' '}
              {exactMoney(evidence.assetOut)}。
            </p>
            <p>
              成本核对 {evidence.costsChecked} 项，期初和期末估值共 {evidence.marks} 项，其中{' '}
              {evidence.joint} 项依赖组合价值。
              {evidence.denominator
                ? '买入成交额收益率分母为同期公开买入 ' +
                  exactMoney(evidence.denominator, undefined, 6) +
                  '。'
                : '买入成交额收益率暂不具备排名条件。'}
              历史表现不代表跟单推荐。
            </p>
            {evidence.risks.length > 0 && (
              <p>
                复核提示{' '}
                {evidence.risks
                  .map((code) =>
                    Object.hasOwn(reviewLabels, code) ? reviewLabels[code] : '存在待复核事项',
                  )
                  .join(' · ')}
              </p>
            )}
            <p>
              核算版本 ledger-v1 · 记录 <samp>{evidence.auditId}</samp>
            </p>
          </details>
        )}
        {t.source === 'wallet' && !evidence && (
          <p className="hint">官方参考数据，账户收益尚未独立核实。以下逐笔估算不能用于证明账户盈利。</p>
        )}
        {reference && !evidence && (
          <details className="hint">
            <summary>
              公开买入 {reference.buyCount} 笔 · {micro(reference.buyMicro)} · 收益率参考核算明细
            </summary>
            <p>
              {reference.start ? time(reference.start) + ' 之后' : '全部历史'}，截至{' '}
              {time(reference.cutoff)} 本地时间。账户曲线与平台收益额榜可能采用不同截止时间。
            </p>
            <p>
              期初累计盈亏 {micro(reference.openingMicro, 6)}，期末 {micro(reference.closingMicro, 6)}
              。差额除以买入成交额 {micro(reference.buyMicro, 6)} 得出买入成交额收益率。
            </p>
            <p>
              已逐笔核对正向 {reference.verifiedPages} 页与反向 {reference.pages.length}{' '}
              页。逐笔页面按已加载记录及成交价估算盈亏，未计费用，可能与榜单不同。
            </p>
          </details>
        )}
      </div>
      <section className="panel history">
        <div className="tabs">
          {(['activity', 'positions', 'replay'] as const).map((v, i) => (
            <button
              key={v}
              aria-pressed={view === v}
              onClick={() => {
                if (v !== view) {
                  choose('')
                  setStatus('all')
                  setSort('time')
                  setPositionSort('size')
                  setGrouped(false)
                  setAscending(false)
                  show(v)
                }
              }}
            >
              {['逐笔操作', t.source === 'agent' ? '持仓推算' : '当前持仓', '历史操作'][i]}
            </button>
          ))}
          <button
            title="刷新记录"
            aria-label="刷新记录"
            disabled={busy && !(view === 'positions' && t.source === 'wallet')}
            className="icon"
            onClick={() => {
              if (indexed || (t.source === 'wallet' && view === 'positions')) {
                reload(revision + 1)
              }
              if (!indexed && (view !== 'positions' || t.source !== 'wallet')) refresh()
            }}
          >
            <RefreshCw size={16} />
          </button>
        </div>
        {scoped && evidence && verifiedStart !== undefined && (
          <div className="verification-strip">
            <b>{indexed ? '已核对的链上订单' : '公开成交估算'}</b>
            <button className="link" onClick={() => showPublic(indexed ? evidence.auditId : '')}>
              {indexed ? '查看公开成交估算' : '返回已核对的订单'}
            </button>
          </div>
        )}
        {indexed ? (
          <VerifiedOperations
            key={evidence.auditId + ':' + revision}
            audit={evidence.auditId}
            wallet={t.address}
            period={period}
            start={verifiedStart}
            end={end}
          />
        ) : (
          <>
            {scoped && end > 0 && (
              <div className="hint" role="status">
                {labels[period]} ·{' '}
                {period === 'all' ? '全部历史' : time(periodStart({ window: period, end })) + ' 后'} 至{' '}
                {time(end)}（本地时间） ·{' '}
                {busy
                  ? '正在核对成交和期初成本，已读取 ' + periodData.count + ' 笔'
                  : failed
                    ? '读取不完整，已暂停排名'
                    : periodData.page?.next
                      ? '仅预览最近 ' + periodData.page.count + ' 笔，排序时自动加载全周期'
                      : '已遍历周期内成交 ' + (periodData.page?.count ?? 0) + ' 笔'}
                {periodData.page &&
                  !periodData.page.next &&
                  !!periodData.page.uncertain &&
                  '，其中 ' + periodData.page.uncertain + ' 笔成交或成本无法核实'}
                <p>
                  单笔盈亏按公开成交先进先出估算，未平仓按读取时行情估值。买卖行可能对应同一收益，不可相加。无可靠金额或估值的记录排在末尾。榜单为账户级盈亏。
                </p>
              </div>
            )}
            <div className="history-filter inline">
              <input
                type="search"
                aria-label="筛选预测事件"
                placeholder="筛选预测事件"
                value={filter}
                onChange={(e) => choose(e.target.value)}
              />
              <select
                aria-label="结算状态"
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value as Settlement | 'unknown')
                }}
              >
                <option value="all">全部状态</option>
                {view === 'positions' && t.source === 'agent' ? (
                  <option value="unknown">状态未知</option>
                ) : (
                  <option value="settled">已结算</option>
                )}
                <option value="pending">未结算</option>
              </select>
              <select
                aria-label="排序方式"
                value={view === 'positions' ? positionSort : grouped ? 'group' : sort}
                onChange={(e) => {
                  if (view === 'positions') {
                    setPositionSort(e.target.value as PositionSort)
                    setAscending(false)
                    return
                  }
                  setGrouped(e.target.value === 'group')
                  if (e.target.value !== 'group') setSort(e.target.value as TradeSort)
                  setAscending(false)
                }}
              >
                {view === 'positions' ? (
                  <>
                    <option value="size">按份额</option>
                    <option value="title">按预测事件</option>
                    {t.source === 'wallet' ? (
                      <>
                        <option value="valueMicro">按市值</option>
                        <option value="pnlMicro">按收益额</option>
                      </>
                    ) : (
                      <option value="at">按时间</option>
                    )}
                  </>
                ) : (
                  <>
                    <option value="time">按时间</option>
                    <option value="pnl">按收益额</option>
                    <option value="roi">按收益率</option>
                    {view === 'activity' && <option value="group">按预测分组</option>}
                  </>
                )}
              </select>
              {!grouped && (
                <button className="link" onClick={() => setAscending(!ascending)}>
                  {ascending ? '升序' : '降序'}
                </button>
              )}
            </div>
            {view === 'positions' && t.source === 'wallet' ? (
              <Current
                key={revision}
                t={t}
                period={period}
                matches={matches}
                status={status}
                sort={positionSort}
                ascending={ascending}
              />
            ) : (
              <>
                {failed && (
                  <p className="empty">
                    未能读取公开成交。
                    <button onClick={more} className="link">
                      重试
                    </button>
                  </p>
                )}
                {page && (
                  <>
                    {view === 'activity' ? (
                      <>
                        {displayed.length ? (
                          grouped ? (
                            displayed
                              .slice(0, limit)
                              .map((g, i) => <TradeGroup key={g[0].token} rows={g} first={i === 0} />)
                          ) : (
                            <TradeTable lines={lines.slice(0, limit)} />
                          )
                        ) : (
                          <p className="empty">暂无匹配的成交</p>
                        )}
                        {(grouped ? displayed.length : lines.length) > limit && (
                          <button className="more outline" onClick={() => setLimit((n) => n + 100)}>
                            显示更多结果
                          </button>
                        )}
                      </>
                    ) : view === 'replay' ? (
                      <Timeline
                        key={JSON.stringify([filter, status, page.rows.length, revision])}
                        rows={sortedLines(displayed, 'time', false)}
                        sort={sort}
                        ascending={ascending}
                      />
                    ) : (
                      <>
                        <p className="hint">根据已加载买卖推算未结算净份额，无法证明完整账户持仓。</p>
                        <HoldingList
                          estimated
                          title="推算持仓"
                          rows={orderHoldings(
                            groups.flatMap((g) => {
                              const f = g[0]
                              const known = f.live || f.mark !== null
                              if (
                                f.payout !== null ||
                                (status === 'unknown' && known) ||
                                (status === 'pending' && !known)
                              )
                                return []
                              const size = g.reduce(
                                (n, x) => n + (x.side === 'BUY' ? x.size : -x.size),
                                0,
                              )
                              return size > 0
                                ? [
                                    {
                                      title: f.title,
                                      slug: f.eventSlug ?? null,
                                      marketSlug: f.marketSlug,
                                      outcome: f.outcome,
                                      size: size / unit,
                                      at: f.at,
                                    },
                                  ]
                                : []
                            }),
                            positionSort,
                            ascending,
                          )}
                        />
                      </>
                    )}
                    {page.stale && (
                      <p className="hint">正在显示上次成交快照 · {time(page.at)} 本地时间</p>
                    )}
                    {page.missing && <p className="hint">部分市场估值或结算信息缺失，已保留未知状态。</p>}
                    {page.next && !busy && (
                      <button className="more outline" onClick={more}>
                        {scoped ? '加载全周期成交' : '加载更早的成交'} <ChevronDown size={16} />
                      </button>
                    )}
                  </>
                )}
                {busy && (
                  <p className="empty" role="status">
                    正在读取公开成交…
                  </p>
                )}
              </>
            )}
          </>
        )}
      </section>
    </div>
  )
}
