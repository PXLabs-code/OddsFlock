import { useEffect, useState } from 'react'
import { ArrowDownRight, ArrowUpRight, ChevronLeft, ChevronRight, Search } from 'lucide-react'
import type { WeeklyDirectory, WeeklyRow } from '@/v4/evidence/model'
import { readWeekly } from '@/v4/client'
import { Link, useDesk, go } from './navigation'
import { money, shortAddress, tone, utc } from './format'
import { Avatar } from './art'

const pageSize = 20
type Segment = 'all' | 'higher' | 'lower' | 'outside' | 'missing'
function change(row: WeeklyRow) {
  return row.initialRank != null && row.platformRank !== null ? row.initialRank - row.platformRank : null
}
function belongs(row: WeeklyRow, segment: Segment) {
  const delta = change(row)
  if (segment === 'higher') return delta !== null && delta > 0
  if (segment === 'lower') return delta !== null && delta < 0
  if (segment === 'outside') return row.platformRank !== null && row.platformRank > 500
  if (segment === 'missing') return row.standing === 'not_seen'
  return true
}

function Movement({ row }: { row: WeeklyRow }) {
  const { t } = useDesk()
  const delta = change(row)
  if (row.standing === 'not_seen') return <small>{t('未见', 'Not seen')}</small>
  if (row.standing === 'unavailable') return <small>{t('来源故障', 'Unavailable')}</small>
  if (delta === null || !delta) return <span>{delta === null ? '—' : t('持平', 'Flat')}</span>
  return (
    <span className={tone(delta)}>
      {delta > 0 ? <ArrowUpRight size={16} /> : <ArrowDownRight size={16} />}
      {delta > 0 ? '+' : ''}
      {delta}
    </span>
  )
}

function WeeklyRows({ list, fixed }: { list: WeeklyDirectory; fixed: boolean }) {
  const { t } = useDesk()
  const [page, setPage] = useState(0)
  const [query, search] = useState('')
  const [segment, select] = useState<Segment>('all')
  const sample = fixed ? list.fixed : list.current
  if (!sample)
    return (
      <div role="status" className="of-box">
        {fixed
          ? list.archiveUnavailable
            ? t('观察库不可用，请检查本机文件。', 'The local observation store is unavailable.')
            : t(
                '还没有固定样本。在本机运行 npm run observe:v4 即可从周榜记录首批 500 个地址。',
                'No fixed sample yet. Run npm run observe:v4 locally to capture the first 500 addresses.',
              )
          : t(
              '周榜暂时不可用，可刷新重试。',
              'The weekly leaderboard is unavailable. Refresh to try again.',
            )}
      </div>
    )
  const term = query.trim().toLowerCase()
  const visible = sample.rows.filter(
    (r) => belongs(r, segment) && (r.name?.toLowerCase().includes(term) || r.address.includes(term)),
  )
  const last = Math.max(0, Math.ceil(visible.length / pageSize) - 1)
  const current = Math.min(page, last)
  const start = current * pageSize
  const move = (index: number) => {
    setPage(index)
    document.getElementById('weekly-head')?.scrollIntoView({ block: 'start' })
  }
  return (
    <>
      <p className="of-muted">
        {utc(sample.asOf, true)} ·{' '}
        {fixed
          ? t(
              '按首次周榜顺序保留 500 个地址。变化为首次与本次官方排名之差，正数表示名次提升。本轮未见表示在本次返回的最多 1,000 名中找不到该地址。',
              '500 addresses in initial order. Positive changes mean higher official rank since the first observation. Not seen means absent from the latest response of up to 1,000 rows.',
            )
          : t(
              '官方 7 天盈利榜前 500 名。打开详情可查看单个公开地址的平仓记录和曲线。',
              'Up to 500 leaders by official weekly PnL. Open any address to inspect closed positions and history.',
            )}{' '}
        {t('公开交易者未核验为 Agent。', 'These traders are not verified agents.')}
      </p>
      {fixed && sample.rows.some((r) => r.standing === 'unavailable') && (
        <p role="alert" className="of-warning">
          {t(
            '最近一次周榜读取失败，保留首次顺序和名次，缺失的本期业绩不作推算。',
            'The latest weekly read failed. Only the initial order and ranks are available.',
          )}
        </p>
      )}
      <div className="of-split" id="weekly-head">
        <div className="of-query">
          <label>
            <Search size={16} />
            <input
              type="search"
              aria-label={t('查找样本', 'Search sample')}
              placeholder={fixed ? t('地址', 'Address') : t('名称或地址', 'Name or address')}
              maxLength={90}
              value={query}
              onChange={(e) => {
                search(e.target.value)
                setPage(0)
              }}
            />
          </label>
        </div>
        {fixed && (
          <div className="of-sample-tabs">
            {(
              [
                ['all', t('全部', 'All')],
                ['higher', t('排名上升', 'Higher')],
                ['lower', t('排名下降', 'Lower')],
                ['outside', t('500 名后', 'Below 500')],
                ['missing', t('本轮未见', 'Not seen')],
              ] as const
            ).map(([key, title]) => (
              <button
                key={key}
                aria-pressed={segment === key}
                onClick={() => {
                  select(key)
                  setPage(0)
                }}
              >
                {title}
              </button>
            ))}
          </div>
        )}
      </div>
      <div data-testid="weekly-rows" className={'of-sample-list' + (fixed ? ' is-fixed' : '')}>
        <div className="of-sample-row of-muted">
          <span>{t('排名', 'Rank')}</span>
          <span>{t('交易者', 'Trader')}</span>
          {fixed && <span>{t('变化', 'Change')}</span>}
          <span>PnL · USD</span>
          <span />
        </div>
        {visible.slice(start, start + pageSize).map((row) => (
          <Link
            className="of-sample-row"
            key={row.address}
            data-testid="weekly-row"
            to={{ agent: 'poly-' + row.address, period: 'week' }}
          >
            <span>{row.platformRank ?? '—'}</span>
            <div>
              <Avatar id={row.address} size={34} />
              <div>
                <b>{row.name && row.name !== row.address ? row.name : shortAddress(row.address)}</b>
                {row.name && row.name !== row.address && <small>{shortAddress(row.address)}</small>}
                {fixed && (
                  <small>
                    {t('首次 #', 'Initial #')}
                    {row.initialRank}
                  </small>
                )}
              </div>
            </div>
            {fixed && <Movement row={row} />}
            <strong className={tone(row.pnlMicro)}>{money(row.pnlMicro, true)}</strong>
            <ChevronRight size={16} />
          </Link>
        ))}
        {!visible.length && <p className="of-empty">{t('没有匹配的记录。', 'No matching records.')}</p>}
      </div>
      <div className="of-split">
        <span className="of-muted" aria-live="polite">
          {visible.length ? start + 1 : 0}–{Math.min(visible.length, start + pageSize)} / {visible.length}
        </span>
        <div className="of-inline">
          <button
            className="of-icon"
            aria-label={t('上一页', 'Previous page')}
            onClick={() => move(current - 1)}
            disabled={!current}
          >
            <ChevronLeft size={17} />
          </button>
          <span>
            {current + 1} / {last + 1}
          </span>
          <button
            className="of-icon"
            aria-label={t('下一页', 'Next page')}
            onClick={() => move(current + 1)}
            disabled={current >= last}
          >
            <ChevronRight size={17} />
          </button>
        </div>
      </div>
    </>
  )
}

export function Weekly() {
  const {
    data: { viewer },
    route,
    t,
    refresh,
  } = useDesk()
  const [list, set] = useState<WeeklyDirectory | null>()
  const fixed = route.scope === 'fixed'
  useEffect(() => {
    const ctl = new AbortController()
    readWeekly(viewer.id, ctl.signal)
      .then((r) => {
        if (!ctl.signal.aborted) set(r)
      })
      .catch(() => {
        if (!ctl.signal.aborted) set(null)
      })
    return () => ctl.abort()
  }, [viewer.id, refresh])
  return (
    <section className="of-panel of-stack of-weekly" data-testid="weekly">
      <div className="of-split">
        <h2>{t('周榜观察', 'Weekly sample')}</h2>
        <div className="of-toggle">
          <button
            data-testid="weekly-live"
            aria-pressed={!fixed}
            onClick={() => go(route, { scope: 'weekly' }, true)}
          >
            {t('当前前 500', 'Current top 500')}
          </button>
          <button
            data-testid="weekly-fixed"
            aria-pressed={fixed}
            onClick={() => go(route, { scope: 'fixed' }, true)}
          >
            {t('固定样本', 'Fixed group')}
          </button>
        </div>
      </div>
      {list === undefined ? (
        <span className="of-muted" role="status">
          {t('读取中…', 'Loading…')}
        </span>
      ) : list === null ? (
        <p role="alert">
          {t('读取失败，请刷新重试。', 'Could not load observations. Refresh to retry.')}
        </p>
      ) : (
        <WeeklyRows key={route.scope} list={list} fixed={fixed} />
      )}
    </section>
  )
}
