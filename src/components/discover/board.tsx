import { useState } from 'react'
import { ChevronLeft, ChevronRight, SlidersHorizontal } from 'lucide-react'
import { type Source, type Row, windows, type Board, key } from '@/v7/model'
import { Identity, StarButton, Gain, Spark, time, name } from './bits'
import type { Accounts } from './data'

export type Filters = { min: number; cost: number; positive: boolean }
export const clear: Filters = { min: 0, cost: 0, positive: false }
export type Metric = 'pnl' | 'roi'
export function filterRows(data: Board | undefined, metric: Metric, filters: Filters, query: string) {
  const q = query.trim().toLowerCase()
  const ranked = (data?.rows ?? [])
    .filter((r) => metric === 'pnl' || r.roi !== null)
    .sort((x, y) => (metric === 'roi' ? y.roi! - x.roi! : x.rank - y.rank))
  return ranked
    .map((r, i) =>
      metric === 'roi' ? { ...r, rank: ranked.findIndex((t) => t.roi === ranked[i].roi) + 1 } : r,
    )
    .filter(
      (r) =>
        (r.name.toLowerCase().includes(q) || r.address.includes(q)) &&
        (!filters.positive || (r.pnl ?? 0) > 0) &&
        (r.count ?? 0) >= filters.min &&
        (r.source === 'agent' || (r.cost ?? 0) >= filters.cost),
    )
}

type Props = {
  a: Accounts
  data?: Board
  failed?: boolean
  selected?: Row
  source: Source
  period: string
  metric: Metric
  page: number
  rows: Row[]
  filters: Filters
  choose: (r: Row) => void
  detail: (r: Row) => void
  setPeriod: (v: string) => void
  sort: (v: Metric) => void
  filter: (v: Filters) => void
  paginate: (n: number) => void
  retry: () => void
}
export function Ranking({
  a,
  data,
  failed,
  selected,
  source,
  period,
  metric,
  page,
  rows,
  filters,
  choose,
  detail,
  setPeriod,
  sort,
  filter,
  paginate,
  retry,
}: Props) {
  const [open, toggle] = useState(false)
  const agent = source === 'agent',
    roi = metric === 'roi'
  const loading = data?.rows.some((r) => r.source === 'wallet' && r.roi === null && !r.reason)
  const count = Math.ceil(rows.length / 7)
  const active = Object.values(filters).filter(Boolean).length
  return (
    <section className="panel ranking">
      <div className="controls split">
        <div className="segments major">
          {(['pnl', 'roi'] as const).map((k) => (
            <button key={k} aria-pressed={metric === k} onClick={() => sort(k)}>
              {k === 'roi' ? '收益率榜' : '收益额榜'}
            </button>
          ))}
        </div>
        <div className="inline">
          <div className="segments periods">
            {Object.entries(windows[source]).map(([id, value]) => (
              <button key={id} aria-pressed={period === id} onClick={() => setPeriod(id)}>
                {value}
              </button>
            ))}
          </div>
          <button className="filter" onClick={() => toggle(!open)} aria-expanded={open}>
            <SlidersHorizontal size={17} />
            筛选{active || ''}
          </button>
        </div>
      </div>
      {(open || active > 0) && (
        <div className="filters">
          <label>
            {agent ? '买入' : '平仓'}笔数 ≥{' '}
            <input
              type="number"
              min="0"
              value={filters.min || ''}
              placeholder="0"
              onChange={(e) => filter({ ...filters, min: Math.max(0, Number(e.target.value)) })}
            />
          </label>
          {!agent && (
            <label>
              买入成本 ≥ $
              <input
                type="number"
                min="0"
                value={filters.cost || ''}
                placeholder="0"
                onChange={(e) => filter({ ...filters, cost: Math.max(0, Number(e.target.value)) })}
              />
            </label>
          )}
          <label>
            <input
              type="checkbox"
              checked={filters.positive}
              onChange={(e) => filter({ ...filters, positive: e.target.checked })}
            />{' '}
            仅盈利
          </label>
          <button
            className="link"
            onClick={() => {
              filter(clear)
              toggle(false)
            }}
          >
            清除筛选
          </button>
        </div>
      )}
      {data && (
        <div className="summary-line split">
          <span>
            {agent ? (
              <>
                {data.rows.length} 个 Agent{data.total > data.rows.length ? ' 入样' : ' 上榜'} ·{' '}
                <b className="gain">{data.rows.filter((r) => r.pnl! > 0).length} 个盈利</b>
              </>
            ) : (
              <>
                Polymarket 盈利榜前 {data.rows.length} 名
                {roi ? ' · ' + data.rows.filter((x) => x.roi !== null).length + ' 个可计算' : ''}
              </>
            )}
          </span>
          <small>
            {agent ? 'Olas 快照 ' : ''}
            {time(data.at)} UTC
          </small>
        </div>
      )}
      <div className="rank-grid labels">
        <span>#</span>
        <span>{agent ? 'Agent' : '钱包'}</span>
        <span className="link">{roi ? (agent ? '收益率' : '平仓收益率') : '收益额'} ↓</span>
        <span>{roi ? '收益额' : agent ? '收益率' : '平仓收益率'}</span>
        <span>{agent ? '买入笔数' : '盈利占比'}</span>
        <span>{agent ? '准确率' : roi ? '已平仓' : '收益走势'}</span>
        <span>操作</span>
      </div>
      {!data && !failed && (
        <div role="status" aria-label="正在加载榜单">
          {Array.from({ length: 7 }, (_, i) => (
            <div className="skeleton" key={i} />
          ))}
        </div>
      )}
      {failed && (
        <div role="alert" className="empty">
          公开数据暂时无法读取。
          <button className="link" onClick={retry}>
            重新加载
          </button>
        </div>
      )}
      {data && rows.length === 0 && (
        <div className="empty">
          {loading ? '正在核对平仓成本…' : '暂无符合条件的排名，请更换周期或筛选条件。'}
        </div>
      )}
      {rows.slice((page - 1) * 7, page * 7).map((r) => {
        const active = selected && key(r) === key(selected)
        const gain = <Gain value={r.pnl} />
        const percent =
          r.roi === null ? <small>{r.reason ?? '核算中'}</small> : <Gain value={r.roi} rate />
        const accuracy = r.accuracy === null ? <small>—</small> : (r.accuracy * 100).toFixed(1) + '%'
        return (
          <div
            data-testid="rank-row"
            key={r.address}
            className={'rank-grid rank-row' + (active ? ' selected' : '')}
          >
            <span className={'place medal' + r.rank}>{r.rank}</span>
            <div className="person">
              <button onClick={() => detail(r)} aria-label={'查看 ' + name(r) + ' 详情'}>
                <Identity t={r} />
              </button>
              <StarButton t={r} a={a} />
            </div>
            <div>{roi ? percent : gain}</div>
            <div>{roi ? gain : percent}</div>
            <span>{agent ? r.count : accuracy}</span>
            <div>{agent ? accuracy : roi ? r.count : <Spark values={r.trend} />}</div>
            <button className="quick" onClick={() => choose(r)} aria-label={'模拟跟单 ' + name(r)}>
              跟单
            </button>
          </div>
        )
      })}
      {count > 0 && (
        <div className="pagination">
          <button aria-label="上一页" disabled={page <= 1} onClick={() => paginate(page - 1)}>
            <ChevronLeft size={16} />
          </button>
          {Array.from({ length: count }, (_, n) => n + 1)
            .filter((n) => count <= 6 || Math.abs(n - page) < 2 || n === 1 || n === count)
            .map((n) => (
              <button aria-current={n === page ? 'page' : undefined} key={n} onClick={() => paginate(n)}>
                {n}
              </button>
            ))}
          <button aria-label="下一页" disabled={page >= count} onClick={() => paginate(page + 1)}>
            <ChevronRight size={16} />
          </button>
        </div>
      )}
    </section>
  )
}
