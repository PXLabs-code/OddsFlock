import { useState } from 'react'
import { ChevronLeft, ChevronRight, SlidersHorizontal } from 'lucide-react'
import { type Source, type Row, windows, type Board, key } from '@/types/model'
import { Identity, StarButton, Gain, Spark, time, name } from '@/components/bits'
import type { Accounts } from '@/features/dashboard/data'

export type Filters = { min: number; cost: number; positive: boolean }
export const clear: Filters = { min: 0, cost: 0, positive: false }
export type Metric = 'pnl' | 'roi'
function eligible(r: Row) {
  return !r.reason && r.cost !== null && r.cost > 0 && r.roi !== null && r.pnl !== null
}
export function filterRows(data: Board | undefined, metric: Metric, filters: Filters, query: string) {
  const q = query.trim().toLowerCase()
  const profit = metric === 'pnl' ? data?.profitRows : undefined
  const verified = new Map(data?.rows.map((r) => [r.address, r]))
  const ranked = (profit ?? data?.rows ?? [])
    .filter((r) => (profit ? Number.isFinite(r.pnl) : eligible(r)))
    .sort((x, y) =>
      metric === 'roi' && x.roiRank !== undefined && y.roiRank !== undefined
        ? x.roiRank - y.roiRank || x.rank - y.rank
        : y[metric]! - x[metric]! || x.rank - y.rank,
    )
  return ranked
    .map((r) => ({
      ...r,
      ...(profit && verified.get(r.address)?.pnl === r.pnl ? verified.get(r.address) : {}),
      rank:
        r.roiRank === undefined
          ? ranked.findIndex((t) => t[metric] === r[metric]) + 1
          : metric === 'roi'
            ? r.roiRank
            : r.rank,
    }))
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
  retrySeconds?: number
  selected?: Row
  source: Source
  period: string
  metric: Metric
  page: number
  rows: Row[]
  filters: Filters
  choose: (r: Row) => void
  detail: (r: Row, view?: 'replay') => void
  selectRow: (r: Row) => void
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
  retrySeconds,
  selected,
  source,
  period,
  metric,
  page,
  rows,
  filters,
  choose,
  selectRow,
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
  const label = (windows[source] as Record<string, string>)[period]
  const amount = label + '收益额'
  const rate = label + '收益率'
  const loading = data?.refreshing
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
            {agent ? '买入笔数' : '已结束头寸'} ≥{' '}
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
              期内买入额 ≥ $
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
          <details>
            <summary>
              {agent ? 'Olas 收益额前 100' : 'Polymarket'} · 入榜{' '}
              {roi ? data.rows.length : (data.profitRows?.length ?? data.rows.length)}/
              {data.sample ?? data.total}
              {agent && (
                <>
                  {' '}
                  ·{' '}
                  <b className="gain">
                    {data.rows.filter((r) => eligible(r) && r.pnl! > 0).length} 个盈利
                  </b>
                </>
              )}
            </summary>
            <div>
              {agent
                ? '来源共 ' + data.total + ' 个 Agent，按入榜样本重排。'
                : '收益额榜展示平台同期收益额前 100。收益率榜仅在已核验样本中排名，按同一时间窗的公开买入额计算收益率。两种收益额截止时刻可能不同，无法匹配时显示 —。收益率未入榜原因如下。'}
              {Object.entries(data.excluded ?? {}).map(([reason, count]) => (
                <span key={reason}>
                  {reason} {count}。{' '}
                </span>
              ))}
              {data.snapshot && (
                <span>
                  快照 <samp>{data.snapshot}</samp>
                </span>
              )}
            </div>
          </details>
          <small>
            {loading
              ? '更新中，显示上次快照 · '
              : data.partial
                ? '部分账户待更新 · '
                : data.stale
                  ? '数据延迟 · '
                  : ''}
            {!roi && data.profitRows
              ? '平台采集截至 ' + time(data.at)
              : '截至 ' + time(data.cutoff ?? data.at)}{' '}
            本地时间
          </small>
        </div>
      )}
      <div className="rank-grid labels">
        <span>#</span>
        <span>{agent ? 'Agent' : '钱包'}</span>
        <span className="link">{roi ? rate : amount} ↓</span>
        <span>{roi ? amount : rate}</span>
        <span>{agent ? '买入笔数' : '盈利占比'}</span>
        <span>{agent ? '准确率' : roi ? '已结束' : '收益走势'}</span>
        <span>操作</span>
      </div>
      {!data && !failed && (
        <div role="status" aria-label="正在加载榜单">
          <small className="hint">
            正在读取{label}榜单，首次核算需要逐项核对公开数据，完成后自动显示。
          </small>
          {Array.from({ length: 7 }, (_, i) => (
            <div className="skeleton" key={i} />
          ))}
        </div>
      )}
      {failed && (
        <div role="alert" className={data ? 'hint retry-note' : 'empty'}>
          {data?.stale
            ? '更新失败，正在显示上次成功的快照。'
            : data
              ? '部分账户暂时无法更新。'
              : '公开数据暂时无法读取。'}
          {!!retrySeconds && <span> 暂需等待，系统将在 {retrySeconds} 秒后自动重试。</span>}
          <button className="link" onClick={retry}>
            重新加载
          </button>
        </div>
      )}
      {data && !failed && rows.length === 0 && (
        <div className="empty">
          {loading ? '正在核算收益…' : '暂无符合条件的排名，请更换周期或筛选条件。'}
        </div>
      )}
      {rows.slice((page - 1) * 7, page * 7).map((r) => {
        const active = selected && key(r) === key(selected)
        const gain = <Gain value={r.pnl} />
        const percent = r.roi === null ? <small>—</small> : <Gain value={r.roi} rate />
        const accuracy = r.accuracy === null ? <small>—</small> : (r.accuracy * 100).toFixed(2) + '%'
        return (
          <div
            data-testid="rank-row"
            onClick={(e) => {
              if (!(e.target as HTMLElement).closest('button')) selectRow(r)
            }}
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
            <div>
              {agent ? accuracy : roi ? r.count : r.trend.length ? <Spark values={r.trend} /> : '—'}
            </div>
            <div className="rank-actions">
              <button className="link" onClick={() => detail(r)} aria-label={'操作详细 ' + name(r)}>
                操作详细
              </button>
              <button className="quick" onClick={() => choose(r)} aria-label={'模拟跟单 ' + name(r)}>
                跟单
              </button>
            </div>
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
