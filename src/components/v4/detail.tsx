import {
  FlaskConical,
  ArrowLeft,
  ArrowUpRight,
  Check,
  Copy,
  LoaderCircle,
  TriangleAlert,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { readDetail } from '@/v4/client'
import type { Agent, DetailData, Position } from '@/v4/types'
import { History, Periods, Profile, Row, Rules, Source, Stat } from './bits'
import { Avatar } from './art'
import { Chart } from './chart'
import { AddressTrail } from './trail'
import { Decline, HistoryEvidence } from './performance'
import { Follow } from './follow'
import { exact, explanation, money, percent, periodName, tone, utc } from './format'
import { Link, useDesk } from './navigation'

function Back() {
  const { t } = useDesk()
  return (
    <Link to={{}} className="of-back">
      <ArrowLeft size={16} />
      {t('排行榜', 'Leaderboard')}
    </Link>
  )
}
function CreatorHistory({ id }: { id: string }) {
  const { data, t } = useDesk()
  const agents = data.agents.filter((a) => a.creatorId === id)
  if (!agents.length) return <p className="of-empty">{t('找不到该登记人。', 'Creator not found.')}</p>
  const archived = agents.filter((a) => a.archivedAt !== null).length
  return (
    <section className="of-panel of-stack">
      <div className="of-split">
        <h2>{t('创建者履历', 'Creator history')}</h2>
        <Link to={{ creator: id }} className="of-text">
          {id}
          <ArrowUpRight size={15} />
        </Link>
      </div>
      <p className="of-muted">
        {t('登记总数', 'Listings')} {agents.length} · {t('活跃', 'Active')} {agents.length - archived} ·{' '}
        {t('已归档', 'Archived')} {archived}
      </p>
      <History agents={agents} />
    </section>
  )
}
export function Creator() {
  const {
    route: { creator },
    t,
  } = useDesk()
  return (
    <>
      <Back />
      <div className="of-heading">
        <h1>
          {t('创建者', 'Creator')} · {creator}
        </h1>
      </div>
      <CreatorHistory id={creator} />
    </>
  )
}
function Address({ address }: { address: string }) {
  const { t } = useDesk()
  const [copy, setCopy] = useState<'ok' | 'manual'>()
  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(address)
      setCopy('ok')
    } catch {
      setCopy('manual')
    }
  }
  return (
    <div className="of-address">
      <code>{address}</code>
      <button
        className="of-icon"
        onClick={copyAddress}
        aria-label={t('复制地址', 'Copy address')}
        title={t('复制地址', 'Copy address')}
      >
        {copy === 'ok' ? <Check size={15} /> : <Copy size={15} />}
      </button>
      {copy && (
        <small role="status">
          {copy === 'ok' ? t('已复制', 'Copied') : t('请手动复制地址', 'Select and copy the address')}
        </small>
      )}
      <Profile address={address} full />
    </div>
  )
}
function Identity({ agent: a }: { agent: Agent }) {
  const { t } = useDesk()
  return (
    <div className="of-detail-heading">
      <Avatar id={a.polymarketAddress} size={68} />
      <div>
        <div className="of-inline">
          <h1>{a.name}</h1>
          <span className="of-muted">
            {a.reference
              ? t('公开交易者参考', 'Public trader reference')
              : a.archivedAt !== null
                ? t('Agent 已归档', 'Archived agent')
                : t('登记 Agent · 未核验', 'Listed agent · Unverified')}
          </span>
        </div>
        <div className="of-inline of-meta">
          {!a.reference && (
            <>
              <Link className="of-text" to={{ creator: a.creatorId }}>
                {a.creatorId}
                <ArrowUpRight size={14} />
              </Link>
              <span>
                {t('登记于', 'Listed')} {utc(a.createdAt, true)}
              </span>
            </>
          )}
          <Source agent={a} />
          {a.fetchedAt !== null && <span>{utc(a.fetchedAt, true)}</span>}
        </div>
      </div>
      <div className="of-detail-meta">
        <Address address={a.polymarketAddress} />
        {!a.reference && (
          <>
            <p>{a.description}</p>
            {a.disclosure && (
              <p className="of-help" data-testid="disclosure-summary">
                v{a.disclosure.version}
                {' · '}
                {utc(a.disclosure.publishedAt, true)} ·{' '}
                {t('全部版本待核问题', 'Questions pending across versions')} {a.disclosure.outstanding}
                {a.listingActivity?.currentVersion !== undefined && (
                  <>
                    {' · '}
                    {t(
                      '本期当前版本时段内末次活动头寸',
                      'Last active in this period during the latest version',
                    )}{' '}
                    {a.listingActivity.currentVersion}
                  </>
                )}
              </p>
            )}
            <p className="of-help" data-testid="listing-history">
              {t(
                '榜单展示地址历史，无法确认由此策略产生。',
                'Rankings show address history. Strategy attribution is unverified.',
              )}
              {a.listingActivity ? (
                <>
                  {t(
                    ' 本期按平仓头寸末次活动统计，登记前（含当秒） ',
                    ' Closed positions by last activity in this period, through listing time ',
                  )}
                  {a.listingActivity.before}
                  {t(' 笔，登记后至归档或当前 ', ' · after listing until archive or now ')}
                  {a.listingActivity.after}
                  {t(' 笔。', '.')}
                </>
              ) : (
                t(' 分段数据暂缺。', ' Breakdown unavailable.')
              )}
            </p>
            <small>
              {t('永久编号', 'Listing ID')} · {a.id}
            </small>
          </>
        )}
      </div>
    </div>
  )
}

function OfficialPosition({ position: p }: { position: Position }) {
  const { t } = useDesk()
  const labels: Record<Position['status'], string> = {
    OPEN: t('未平仓', 'Open'),
    REDEEMABLE: t('待赎回', 'Redeemable'),
    REDEEMABLE_LOST: t('待赎回（未胜出）', 'Redeemable (lost)'),
    MERGEABLE: t('可合并', 'Mergeable'),
  }
  return (
    <article className="of-position">
      <div>
        {p.slug && /^[a-z0-9][a-z0-9_-]{0,240}$/i.test(p.slug) ? (
          <a
            className="of-text"
            href={'https://polymarket.com/event/' + p.slug}
            target="_blank"
            rel="noopener noreferrer"
          >
            {p.title}
            <ArrowUpRight size={14} />
          </a>
        ) : (
          <b>{p.title}</b>
        )}
        <span>
          {p.outcome} · {labels[p.status]}
        </span>
      </div>
      <Stat label={t('份数', 'Size')}>
        {p.size.toLocaleString('en-US', { maximumFractionDigits: 8 })}
      </Stat>
      <Stat label={t('市值', 'Value')}>{money(p.valueMicro)}</Stat>
      <Stat label={t('未实现盈亏', 'Unrealized PnL')} className={tone(p.pnlMicro)}>
        {money(p.pnlMicro, true)}
      </Stat>
    </article>
  )
}
function DetailPanels({ agent: a }: { agent: Agent }) {
  const {
    data: {
      viewer: { id },
      period,
    },
    t,
    refresh,
  } = useDesk()
  const [attempt, retry] = useState(0)
  const [history, setHistory] = useState<{ refresh: number; attempt: number; result?: DetailData }>()
  const address = a.polymarketAddress
  useEffect(() => {
    const ctl = new AbortController()
    readDetail(id, address, period, ctl.signal)
      .then((result) => {
        if (!ctl.signal.aborted) setHistory({ refresh, attempt, result })
      })
      .catch(() => {
        if (!ctl.signal.aborted) setHistory({ refresh, attempt })
      })
    return () => ctl.abort()
  }, [id, period, address, attempt, refresh])
  const loading = !history || history.refresh !== refresh || attempt !== history.attempt
  const result = history?.result
  const positionRows = result?.positions
  const unavailable = (kind: 'positions' | 'history') => (
    <div className="of-split">
      <p className="of-muted">
        {kind === 'positions'
          ? t('公开持仓暂不可用。', 'Positions temporarily unavailable.')
          : t('曲线暂不可用。', 'History temporarily unavailable.')}
      </p>
      <button className="of-text" onClick={() => retry((v) => v + 1)}>
        {t('重试', 'Retry')}
      </button>
    </div>
  )
  const spinner = (
    <p className="of-inline of-muted" role="status">
      <LoaderCircle size={17} />
      {t('正在读取公开数据…', 'Loading public data…')}
    </p>
  )
  return (
    <>
      <section className="of-panel of-stack">
        <div className="of-split">
          <h2>{t('公开业绩', 'Public performance')}</h2>
          <Periods />
        </div>
        <div className="of-stats">
          <Stat label={periodName(period, t) + ' PnL · USD'} className={tone(a.pnlMicro)}>
            {money(a.pnlMicro, true)}
          </Stat>
          <Stat label={t('平仓 ROI 估算', 'Est. closed ROI')} className={tone(a.closed.roiBps)}>
            {percent(a.closed.roiBps, true)}
          </Stat>
          <Stat label={t('平仓头寸数', 'Closed positions')}>{a.closed.events ?? '—'}</Stat>
          <Stat label={t('官方盈利榜', 'Official PnL rank')}>
            {a.platformRank !== null ? '#' + a.platformRank : '—'}
          </Stat>
        </div>
        <div className="of-box">
          <Row label={a.reference ? t('参考样本排名', 'Sample rank') : t('登记榜排名', 'Listing rank')}>
            PnL {a.pnlRank ? '#' + a.pnlRank : '—'} · ROI {a.roiRank ? '#' + a.roiRank : '—'}
          </Row>
          <Row label={t('已实现盈亏 · USDC', 'Realized · USDC')}>
            {a.closed.realizedMicro !== null ? exact(a.closed.realizedMicro) : '—'}
          </Row>
          <Row label={t('估算买入成本 · USDC', 'Est. buy cost · USDC')}>
            {a.closed.costMicro !== null ? exact(a.closed.costMicro) : '—'}
          </Row>
          {a.closed.reason && (
            <p className="of-muted">
              {t('平仓 ROI 暂缺', 'Closed ROI unavailable')} · {explanation(a, t)}
            </p>
          )}
        </div>
        <div className="of-split of-explainer">
          <span className="of-muted">
            {t(
              '平仓 ROI 可能漏计未实现亏损，不能衡量账户总回报。',
              'Closed ROI may omit open losses and cannot measure total account return.',
            )}
          </span>
          <Rules />
        </div>
        {loading ? spinner : result?.points ? <Chart data={result.points} /> : unavailable('history')}
        {!loading && result?.points && <Decline points={result.points} />}
        <p className="of-muted">
          {t(
            '曲线为累计已实现盈亏，与官方周期 PnL 的口径和时点可能不同。',
            'Cumulative realized PnL can differ from the official period figure in timing and methodology.',
          )}
        </p>
      </section>
      <HistoryEvidence key={[address, period, refresh, a.coverage?.asOf].join(':')} agent={a} />
      <section className="of-panel of-stack">
        <div className="of-split">
          <h2>{t('当前公开仓位', 'Current holdings')}</h2>
          <span className="of-muted">USDC{result ? ' · ' + utc(result.asOf, true) : ''}</span>
        </div>
        <p className="of-muted">
          {t(
            '最多展示 10 条当前仓位，含待赎回头寸。与所选历史周期无关，无法推算全部资产。',
            'Up to ten current holdings, including redeemable positions, regardless of the selected period. Total assets cannot be inferred.',
          )}
        </p>
        {loading ? (
          spinner
        ) : positionRows?.length ? (
          <div>
            {positionRows.slice(0, 10).map((p, i) => (
              <OfficialPosition key={i} position={p} />
            ))}
          </div>
        ) : positionRows ? (
          <p className="of-muted">{t('官方未返回当前仓位。', 'No current holdings returned.')}</p>
        ) : (
          unavailable('positions')
        )}
      </section>
    </>
  )
}

export function Detail() {
  const {
    data,
    t,
    route: { agent: id },
  } = useDesk()
  const a =
    data.agents.find((v) => v.id === id) ??
    data.references.find((v) => v.id === id) ??
    (data.pinned?.id === id ? data.pinned : undefined)
  if (!a)
    return (
      <>
        <Back />
        <div className="of-empty">
          {t('未找到该登记或公开交易者。', 'Listing or public trader not found.')}
        </div>
      </>
    )
  return (
    <>
      <Back />
      <Identity agent={a} />
      <div className="of-split-screen">
        <div className="of-primary-column">
          <DetailPanels agent={a} />
          <AddressTrail key={data.period} agent={a} />
          {!a.reference && <CreatorHistory id={a.creatorId} />}
        </div>
        <aside className="of-panel of-sticky of-stack">
          {a.reference ? (
            <>
              <h2>{t('公开交易者参考', 'Public trader reference')}</h2>
              <p className="of-help">
                {t(
                  '仅展示 Polymarket 公开地址表现，无法确认是否由算法执行。站内排名仅比较所选周期官方盈利榜前 10 名样本。',
                  'Public Polymarket address only. Automation is unknown. Local ranks compare up to ten PnL leaders in the selected period.',
                )}
              </p>
              <Profile address={a.polymarketAddress} full />
              <p className="of-warning">
                <TriangleAlert size={16} />
                {t(
                  '历史表现不保证未来收益。单一事件可能导致全部亏损。',
                  'Past results do not guarantee future returns. A single event could cause total loss.',
                )}
              </p>
            </>
          ) : (
            <>
              <Follow agent={a} />
              <p className="of-help">
                {t(
                  '地址业绩可能包含登记前记录、人工交易及其他版本策略。',
                  'The history may include trades before registration, manual orders or other strategy versions.',
                )}
              </p>
            </>
          )}
          {a.archivedAt === null && (
            <>
              <Link
                data-testid="try-paper"
                className="of-button of-ghost"
                to={{ tab: 'paper', agent: 'poly-' + a.polymarketAddress, scope: '' }}
              >
                <FlaskConical size={16} />
                {t('模拟该地址的交易', 'Simulate this address')}
              </Link>
              <small className="of-muted">
                {t('使用虚拟余额，独立记录模拟结果。', 'Virtual balance with a separate paper record.')}
              </small>
            </>
          )}
        </aside>
      </div>
    </>
  )
}
