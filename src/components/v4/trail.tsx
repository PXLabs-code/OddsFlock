import { useState, useEffect } from 'react'
import { Download, History } from 'lucide-react'
import { readTrail } from '@/v4/client'
import type { Agent } from '@/v4/types'
import type { CostState, Trail, TrailEntry } from '@/v4/evidence/model'
import { summarizeTrail, windowRelation } from '@/v4/evidence/trail'
import { money, periodName, percent, tone, utc, type Translate } from './format'
import { useDesk } from './navigation'
import { downloadJson } from './export'
import { Stat } from './bits'
import { ReputationPanel } from '../v5/reputation'

function costLabel(t: Translate, state: CostState) {
  return {
    ok: t('已复算', 'Computed'),
    empty: t('无平仓', 'No closures'),
    unknown_cost: t('成本不明', 'Unknown cost'),
    cost_gap: t('缺少成本', 'Missing cost'),
    invalid: t('数据异常', 'Invalid data'),
    read_failed: t('未读到', 'Read failed'),
    page_limit: t('未读完', 'Truncated'),
    not_sampled: t('未抽查', 'Not sampled'),
  }[state]
}
function SnapshotLine({ row, agent }: { row: TrailEntry; agent: Agent }) {
  const { t } = useDesk()
  const relation = {
    address: t('公开地址', 'Public address'),
    before: t('登记前', 'Before listing'),
    retired: t('归档后', 'After archive'),
    overlap: t('含登记前', 'Overlaps prior history'),
    during: t('登记期内', 'Within listing'),
  }[windowRelation(row, agent)]
  return (
    <li>
      <div>
        <time dateTime={new Date(row.asOf * 1000).toISOString()}>{utc(row.asOf, true)}</time>
        <small>
          {row.source === 'cohort' ? t('固定样本', 'Fixed sample') : t('地址榜单', 'Directory')} ·{' '}
          {relation}
        </small>
      </div>
      <div>
        <span className={tone(row.pnlMicro)}>{money(row.pnlMicro, true)}</span>
        <small>
          {row.standing === 'not_seen'
            ? t('未进样本', 'Outside sample')
            : row.standing === 'unavailable'
              ? t('来源故障', 'Unavailable')
              : row.standing === 'unranked'
                ? t('无榜单值', 'No standing')
                : row.platformRank
                  ? '#' + row.platformRank
                  : '—'}
        </small>
      </div>
      <div>
        <span className={tone(row.roiBps)}>{percent(row.roiBps, true)}</span>
        <small>{costLabel(t, row.state)}</small>
      </div>
    </li>
  )
}

export function AddressTrail({ agent }: { agent: Agent }) {
  const {
    t,
    data: { period, viewer },
    refresh,
  } = useDesk()
  const address = agent.polymarketAddress
  const [retry, bump] = useState(0)
  const [limit, show] = useState(3)
  const [trail, set] = useState<Trail | null>()
  useEffect(() => {
    const ctl = new AbortController()
    readTrail(viewer.id, address, period, ctl.signal)
      .then((result) => {
        if (!ctl.signal.aborted) set(result)
      })
      .catch(() => {
        if (!ctl.signal.aborted) set(null)
      })
    return () => ctl.abort()
  }, [viewer.id, address, period, refresh, retry])
  const samples = trail?.samples ?? []
  const summary = summarizeTrail(samples, agent)
  const download = () => {
    if (!trail) return
    downloadJson('oddsflock-' + address + '-' + period, {
      schema: 'oddsflock.public-observations.v1',
      provider: 'Polymarket Data API v2',
      units: {
        timestamp: 'unix-seconds',
        pnlMicro: 'USD 1e-6',
        realizedMicro: 'USDC 1e-6',
        costMicro: 'USDC 1e-6',
        roiBps: 'estimated closed return in basis points',
        winRateBps: 'positive closed positions in basis points',
      },
      ...trail,
    })
  }
  return (
    <>
      {!agent.reference && agent.disclosure && <ReputationPanel agent={agent} trail={trail} />}
      <section className="of-panel of-stack" data-testid="trail">
        <div className="of-split">
          <h2 className="of-inline">
            <History size={19} aria-hidden />
            {t('本机观察记录', 'Local observations')} · {periodName(period, t)}
          </h2>
          {samples.length > 0 && (
            <button className="of-text" onClick={download} data-testid="export-observations">
              <Download size={16} />
              {t('导出 JSON', 'Export JSON')}
            </button>
          )}
        </div>
        {trail === undefined ? (
          <span role="status" className="of-muted">
            {t('读取中…', 'Loading…')}
          </span>
        ) : trail === null ? (
          <div className="of-split">
            <span className="of-muted">{t('观察库暂不可用。', 'Observation store unavailable.')}</span>
            <button className="of-text" onClick={() => bump((v) => v + 1)}>
              {t('重试', 'Retry')}
            </button>
          </div>
        ) : !samples.length ? (
          <p className="of-muted">
            {t('本机尚未在这个周期记录该地址。', 'No local records for this address and period.')}
          </p>
        ) : (
          <>
            <div className="of-stats">
              <Stat label={t('观测时点', 'Observations')}>{summary.hours}</Stat>
              <Stat label={t('覆盖日期 · UTC', 'Dates · UTC')}>{summary.days}</Stat>
              <Stat label={t('可读 PnL', 'PnL available')}>
                {summary.readable}/{summary.hours}
              </Stat>
              <Stat label={t('可算平仓 ROI', 'Closed ROI available')}>
                {summary.eligible}/{summary.hours}
              </Stat>
            </div>
            <div>
              <div className="of-trail-head">
                <span>{t('观察时间', 'Observation')}</span>
                <span>PnL · USD</span>
                <span>{t('平仓 ROI', 'Closed ROI')}</span>
              </div>
              <ul className="of-trail">
                {samples.slice(0, limit).map((s) => (
                  <SnapshotLine key={s.asOf} row={s} agent={agent} />
                ))}
              </ul>
              {samples.length > 3 && (
                <button className="of-text" onClick={() => show(limit === 3 ? samples.length : 3)}>
                  {limit === 3 ? t('查看全部记录', 'Show all observations') : t('收起', 'Show less')}
                </button>
              )}
            </div>
            {!agent.reference && (
              <p className="of-help">
                {t('统计窗口完全处于登记期的观察次数', 'Windows entirely within the listing')} ·{' '}
                {summary.within}/{summary.hours}
                {t('。时间吻合无法证明策略归属。', '. Timing alone cannot establish strategy ownership.')}
              </p>
            )}
          </>
        )}
        <small className="of-muted">
          {t(
            '每个 UTC 小时最多展示一条，最近 48 条。滚动周期会重叠，不能相加。仅在读取榜单或运行采样时记录公开数据。',
            'Up to 48 observations, one per UTC hour. Rolling periods overlap and cannot be added. Public data is recorded on board reads or during sampling.',
          )}
        </small>
      </section>
    </>
  )
}
