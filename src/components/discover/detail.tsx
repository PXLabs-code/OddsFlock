import { useState, useEffect } from 'react'
import { ArrowUpRight, ChevronDown, Copy, RefreshCw, Layers, Play, Pause } from 'lucide-react'
import { type Target, type Fill, type Row, unit, type Rules } from '@/v7/model'
import { simulate, valid, type Result } from '@/v7/simulation'
import type { Position } from '@/v4/types'
import { type Accounts, read, useHistory } from './data'
import { Gain, Stats, micro, price, qty, time, Portrait, name, short, StarButton } from './bits'

function tradeTime(at: number) {
  const iso = new Date(at * 1000).toISOString()
  return (
    <time dateTime={iso} title={iso}>
      {iso.slice(0, 19).replace('T', ' ')}
    </time>
  )
}
function TradeGroup({ rows, first }: { rows: Fill[]; first: boolean }) {
  const latest = rows[0]
  let balance = 0,
    cost = 0,
    proceeds = 0
  const records = []
  for (const f of rows.slice().reverse()) {
    const buy = f.side === 'BUY',
      action = buy ? (balance > 0 ? '加仓' : '买入') : '卖出'
    if (buy) cost += f.amount
    else proceeds += f.amount
    balance += buy ? f.size : -f.size
    records.push(
      <tr key={f.id}>
        <td>{tradeTime(f.at)}</td>
        <td>
          <span className={buy ? 'yes' : 'no'}>{action}</span>
        </td>
        <td>{price(f.price)}</td>
        <td>{qty(f.size)}</td>
        <td>{micro(f.amount, 3)}</td>
        <td>
          <a
            target="_blank"
            rel="noreferrer"
            title="查看链上交易"
            href={'https://polygonscan.com/tx/' + f.hash}
          >
            交易 <ArrowUpRight size={14} />
          </a>
        </td>
      </tr>,
    )
  }
  return (
    <details className="group" open={first}>
      <summary>
        <Layers size={20} />
        <b>{latest.title}</b>
        <span className={latest.outcome.toLowerCase() === 'no' ? 'no' : 'yes'}>{latest.outcome}</span>
        <small>
          {rows.length} 笔{latest.payout !== null ? ' · 已结算' : ''}
        </small>
        <ChevronDown size={17} />
      </summary>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              {['时间 (UTC)', '操作', '成交价', '份额', '成交额', '凭证'].map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>{records}</tbody>
        </table>
      </div>
      <div className="subtotal">
        <span>买入 {micro(cost, 3)}</span>
        <span>卖出 {micro(proceeds, 3)}</span>
        <span>份额净变化 {qty(balance)}</span>
        {latest.payout !== null && <span>每份结算 {price(latest.payout)}</span>}
      </div>
    </details>
  )
}
export function Ledger({ result, live = false }: { result: Result; live?: boolean }) {
  const [view, show] = useState(0)
  const { profit, spent, received, equity, positions, settlements, entries } = result
  const filled = entries.filter((e) => !e.skip).length
  return (
    <>
      <div className="numbers tint">
        <div>
          {live ? '现金余额' : '模拟投入'}
          <strong>{micro(live ? result.cash : spent)}</strong>
        </div>
        <div>
          {live ? '模拟资产' : '卖出与结算'}
          <strong>{live ? (equity === null ? '待估值' : micro(equity)) : micro(received)}</strong>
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
                {['时间 (UTC)', '预测事件', '操作', '原单成交', '模拟成交', '结果'].map((s) => (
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
                    {!e.skip && <small>{qty(e.size)} 份</small>}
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
        <div className="empty">
          {view
            ? '暂无记录'
            : live
              ? '等待下一笔新交易，历史回放不计入模拟收益。'
              : '所选范围内没有可回放的操作。'}
        </div>
      )}
    </>
  )
}
function Playback({ sample, rules }: { sample: Fill[]; rules: Rules }) {
  const [step, seek] = useState(sample.length)
  const [playing, play] = useState(false)
  useEffect(() => {
    if (!playing) return
    const timer = setTimeout(() => {
      seek(step + 1)
      if (step + 1 >= sample.length) play(false)
    }, 850)
    return () => clearTimeout(timer)
  }, [playing, step, sample.length])
  // Today's mark and resolution were not known at the historical trading time.
  const shown =
    step === sample.length
      ? sample
      : sample.slice(sample.length - step).map((f) => ({ ...f, mark: null, payout: null }))
  return (
    <>
      {sample.length > 1 && (
        <div className="playback inline">
          <button
            className="link"
            onClick={() => {
              if (step === sample.length) seek(0)
              play(!playing)
            }}
          >
            {playing ? <Pause size={15} /> : <Play size={15} />}
            {playing ? '暂停' : '逐笔播放'}
          </button>
          <input
            type="range"
            aria-label="回放进度"
            min="0"
            max={sample.length}
            value={step}
            onChange={(e) => {
              play(false)
              seek(Number(e.target.value))
            }}
          />
          <small>
            {step} / {sample.length}
          </small>
        </div>
      )}
      <Ledger result={simulate(shown, rules)} />
    </>
  )
}
function Replay({ rows, rules }: { rows: Fill[]; rules: Rules }) {
  const [count, select] = useState(4)
  const sample = count ? rows.filter((f) => f.side === 'BUY').slice(0, count) : rows
  if (!valid(rules)) return <p className="empty">请先检查模拟跟单参数。</p>
  return (
    <>
      <div className="split replay-line">
        <span>按原成交价 · {count ? '持有至结算' : rules.sync ? '同步卖出' : '不跟随卖出'}</span>
        <select aria-label="回放范围" value={count} onChange={(e) => select(Number(e.target.value))}>
          <option value="4">最近 4 笔买入</option>
          <option value="20">最近 20 笔买入</option>
          <option value="0">全部已加载操作</option>
        </select>
      </div>
      <Playback key={[count, rows.length, rows[0]?.id].join('/')} sample={sample} rules={rules} />
      <p className="hint">
        仅回放已加载的 {sample.length}{' '}
        笔。按原成交价估算，未计入额外费用、滑点和延迟。选择全部操作时按时间顺序模拟买卖。结算款在回放末尾统一入账。
      </p>
    </>
  )
}
function Current({ t, period }: { t: Target; period: string }) {
  const [positions, set] = useState<Position[] | null>()
  useEffect(() => {
    const c = new AbortController()
    void read<Position[] | null>(
      { action: 'positions', source: 'wallet', address: t.address, window: period },
      c.signal,
    )
      .then(set)
      .catch(() => set(null))
    return () => c.abort()
  }, [t.address, period])
  if (!positions?.length)
    return (
      <p className="empty">
        {positions === null ? '持仓暂不可用' : positions ? '暂无公开持仓' : '读取中…'}
      </p>
    )
  return (
    <>
      <p className="hint">当前公开头寸前 10 项，含待领取头寸。</p>
      {positions.map((p, i) => (
        <div className="holding" key={i}>
          <b>{p.title}</b>
          <span>
            {p.outcome} · {p.status}
          </span>
          <span>{p.size} 份</span>
          <span>市值 {micro(p.valueMicro)}</span>
          {p.pnlMicro !== null && <Gain value={p.pnlMicro / unit} />}
        </div>
      ))}
    </>
  )
}

export type View = 'activity' | 'positions' | 'replay'
export function Detail({
  t,
  row,
  view,
  show,
  rules,
  period,
  a,
  alert,
}: {
  t: Target
  row?: Row
  view: View
  show: (v: View) => void
  rules: Rules
  period: string
  a: Accounts
  alert: () => void
}) {
  const { page, busy, failed, more, refresh } = useHistory(t)
  const [copied, copy] = useState('')
  const [filter, choose] = useState('')
  const byToken = new Map<string, Fill[]>()
  for (const f of page?.rows ?? []) {
    if (!byToken.has(f.token)) byToken.set(f.token, [])
    byToken.get(f.token)!.push(f)
  }
  const groups = [...byToken.values()].filter(
    (items) => view !== 'activity' || items[0].title.toLowerCase().includes(filter.toLowerCase()),
  )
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
            {page?.rows[0] && <small>最近交易 {time(page.rows[0].at)} UTC</small>}
          </div>
        </div>
        {row && <Stats row={row} />}
      </div>
      <section className="panel history">
        <div className="tabs">
          {(['activity', 'positions', 'replay'] as const).map((v, i) => (
            <button key={v} aria-pressed={view === v} onClick={() => show(v)}>
              {['逐笔操作', t.source === 'agent' ? '持仓推算' : '当前持仓', '历史回放'][i]}
            </button>
          ))}
          <button
            title="刷新记录"
            aria-label="刷新记录"
            disabled={busy}
            className="icon"
            onClick={refresh}
          >
            <RefreshCw size={16} />
          </button>
        </div>
        {view === 'positions' && t.source === 'wallet' ? (
          <Current t={t} period={period} />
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
                    <div className="split history-filter">
                      <span>已加载 {page.rows.length} 笔 · 按预测和方向分组</span>
                      <input
                        placeholder="筛选预测事件"
                        value={filter}
                        onChange={(e) => choose(e.target.value)}
                      />
                    </div>
                    {groups.length ? (
                      groups.map((g, i) => <TradeGroup key={g[0].token} rows={g} first={i === 0} />)
                    ) : (
                      <p className="empty">暂无匹配的成交</p>
                    )}
                    <p className="hint">
                      净变化仅统计上方已加载的买卖，可能缺少早期仓位、转账或兑换。时间为 UTC。
                    </p>
                  </>
                ) : view === 'replay' ? (
                  <Replay rows={page.rows} rules={rules} />
                ) : (
                  <>
                    <p className="hint">根据已加载买卖推算未结算净份额，无法证明完整账户持仓。</p>
                    {groups
                      .filter((g) => g[0].payout === null)
                      .map((g) => {
                        const size = g.reduce((n, f) => n + (f.side === 'BUY' ? f.size : -f.size), 0)
                        return size > 0 ? (
                          <div className="holding" key={g[0].token}>
                            <b>{g[0].title}</b>
                            <span>{g[0].outcome}</span>
                            <span>{qty(size)} 份</span>
                          </div>
                        ) : null
                      })}
                    {!groups.some((g) => g[0].payout === null) && <p className="empty">暂无未结算记录</p>}
                  </>
                )}
                {page.missing && <p className="hint">部分市场估值或结算信息缺失，已保留未知状态。</p>}
                {page.next && !busy && (
                  <button className="more link" onClick={more}>
                    加载更早的成交 <ChevronDown size={16} />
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
      </section>
    </div>
  )
}
