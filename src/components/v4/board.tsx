import { Weekly } from './weekly'
import { ArrowUpRight, ChevronRight, Crown, Plus, Search, Trophy, X } from 'lucide-react'
import { useState } from 'react'
import { Refine, allRows, includesAgent } from './compare'
import type { Agent } from '@/v4/types'
import { Avatar, Flight } from './art'
import { AgentLink, displayName, Filters, Profile, Rules, Source, Stat } from './bits'
import { Intent, Watch } from './follow'
import {
  exact,
  explanation,
  metricText,
  money,
  percent,
  periodName,
  shortAddress,
  tone,
  utc,
} from './format'
import { go, Link, useDesk } from './navigation'

function Comparison({ leaders }: { leaders: Agent[] }) {
  const {
    t,
    route: { metric, period },
  } = useDesk()
  const values = leaders.map((a) => (metric === 'pnl' ? a.pnlMicro : a.closed.roiBps) ?? 0)
  const min = Math.min(...values, 0),
    max = Math.max(...values, 0)
  const scale = max - min || 1
  const zero = (-100 * min) / scale
  return (
    <div className="of-compare">
      <div className="of-split">
        <span>
          {t('前 ', 'Top ')}
          {leaders.length}
          {t(' 名对比', '')}
        </span>
        <span>
          {periodName(period, t)} ·{' '}
          {metric === 'pnl' ? 'PnL / USD' : t('已平仓 ROI 估算', 'Est. closed ROI')}
        </span>
      </div>
      {leaders.map((a, i) => {
        const v = values[i]
        return (
          <Link key={a.id} className={'of-bar-row ' + tone(v)} to={{ agent: a.id }} title={a.name}>
            <span>{displayName(a)}</span>
            <span className="of-measure" aria-hidden="true">
              <i style={{ left: zero + '%' }} />
              <b
                style={{
                  left: zero + (Math.min(0, v) * 100) / scale + '%',
                  width: (Math.abs(v) * 100) / scale + '%',
                }}
              />
            </span>
            <strong>{metricText(metric, a)}</strong>
          </Link>
        )
      })}
    </div>
  )
}

function Spotlight({ agents }: { agents: Agent[] }) {
  const {
    route: { metric, period },
    t,
  } = useDesk()
  const a = agents[0]
  const other = metric === 'roi' ? 'pnl' : 'roi'
  const tied = agents.length > 1 && (metric === 'roi' ? agents[1].roiRank : agents[1].pnlRank) === 1
  const value = metricText(metric, a)
  return (
    <section className="of-spot">
      <div className="of-spot-head">
        <div className="of-featured">
          <Crown size={16} />
          {periodName(period, t)} · {metric === 'roi' ? t('已平仓 ROI 估算', 'Est. closed ROI') : 'PnL'}{' '}
          {tied ? t('并列榜首', 'joint leaders') : t('榜首', 'leader')}
        </div>
        <Link to={{ agent: a.id }} className="of-star" title={a.name}>
          <Avatar id={a.polymarketAddress} size={48} />
          <span>{displayName(a)}</span>
          <ArrowUpRight size={18} />
        </Link>
        <div className={'of-big ' + (value.length > 10 ? 'of-long' : '')}>
          {value}
          {metric === 'pnl' && <small> USD</small>}
        </div>
        <div className="of-spot-stats">
          <Stat label={other === 'pnl' ? 'PnL · USD' : t('平仓 ROI 估算', 'Est. closed ROI')}>
            {metricText(other, a)}
          </Stat>
          <Stat label={t('平仓头寸', 'Closed positions')}>{a.closed.events ?? '—'}</Stat>
        </div>
      </div>
      <Comparison leaders={agents.slice(0, 5)} />
      <div className="of-spot-action">
        <div>
          <span>
            {a.reference
              ? t('公开交易者参考', 'Public trader')
              : t('登记 Agent · 未核验', 'Agent · Unverified')}
          </span>
          <Profile address={a.polymarketAddress} />
        </div>
        <Link to={{ agent: a.id }} className="of-button">
          {t('查看详情', 'View details')}
          <ArrowUpRight size={16} />
        </Link>
        <span title={a.fetchedAt ? utc(a.fetchedAt, true) : ''}>
          <Source agent={a} />
          {a.fetchedAt && ' · ' + utc(a.fetchedAt, true).slice(11)}
        </span>
      </div>
    </section>
  )
}

function Entry({ agent: a, rank }: { agent: Agent; rank: number | null }) {
  const { t } = useDesk()
  const missing = explanation(a, t)
  const address = shortAddress(a.polymarketAddress)
  return (
    <div
      role="row"
      className="of-entry"
      data-testid={a.reference ? 'trader-row' : 'agent-row'}
      data-agent={a.id}
    >
      <span role="cell" className={'of-rank of-p' + rank}>
        {rank ?? '—'}
      </span>
      <div role="cell" className="of-name-cell">
        <AgentLink agent={a} />
      </div>
      <div
        role="cell"
        className={'of-net ' + tone(a.pnlMicro)}
        title={a.pnlMicro === null ? '' : exact(a.pnlMicro) + ' USD'}
      >
        <small>PnL · USD</small>
        <b>{money(a.pnlMicro, true)}</b>
      </div>
      <div role="cell" className={'of-return ' + tone(a.closed.roiBps)} title={missing}>
        <small>{t('平仓 ROI 估算', 'Est. closed ROI')}</small>
        <b>{percent(a.closed.roiBps, true)}</b>
        {missing && <span className="of-reason">{missing}</span>}
      </div>
      <div role="cell" className="of-count">
        <small>{t('平仓头寸', 'Closed positions')}</small>
        {a.closed.events ?? '—'}
      </div>
      <div role="cell" className="of-public">
        <small>{t('官方排名', 'Official rank')}</small>
        {a.platformRank !== null ? '#' + a.platformRank : '—'}
      </div>
      <div role="cell" className="of-origin">
        <Source agent={a} />
        {a.fetchedAt && <span title={utc(a.fetchedAt, true)}>{utc(a.fetchedAt, true).slice(11)}</span>}
      </div>
      <div role="cell" className="of-cta">
        {a.reference ? (
          <Link to={{ agent: a.id }} className="of-mine" title={address}>
            {t('详情', 'Details')}
            <ChevronRight size={15} />
          </Link>
        ) : (
          <>
            <Watch agent={a} />
            <Intent agent={a} short />
          </>
        )}
      </div>
    </div>
  )
}

function ByRank({
  agents,
  rank,
  publicBoard,
}: {
  agents: Agent[]
  rank: (a: Agent) => number | null
  publicBoard: boolean
}) {
  const {
    t,
    route: { metric },
  } = useDesk()
  const [limit, more] = useState(20)
  return (
    <div
      role="table"
      aria-label={
        publicBoard
          ? t('公开交易者参考', 'Public trader reference')
          : t('登记 Agent 排行榜', 'Agent leaderboard')
      }
      className={'of-table of-metric-' + metric}
    >
      <div role="row" className="of-entry of-columns">
        <span role="columnheader">#</span>
        <span role="columnheader">{publicBoard ? t('交易者', 'Trader') : 'Agent'}</span>
        <span role="columnheader" aria-sort={metric === 'pnl' ? 'descending' : undefined}>
          PnL · USD{metric === 'pnl' ? ' ↓' : ''}
        </span>
        <span role="columnheader" aria-sort={metric === 'roi' ? 'descending' : undefined}>
          {t('平仓 ROI 估算', 'Est. closed ROI')}
          {metric === 'roi' ? ' ↓' : ''}
        </span>
        <span role="columnheader">{t('平仓头寸', 'Closed positions')}</span>
        <span role="columnheader">{t('官方排名', 'Official rank')}</span>
        <span role="columnheader">{t('数据状态', 'Source')}</span>
        <span role="columnheader" className="of-cta">
          {t('操作', 'Action')}
        </span>
      </div>
      {agents.slice(0, limit).map((a) => (
        <Entry key={a.id} agent={a} rank={rank(a)} />
      ))}
      {agents.length > limit && (
        <div role="row">
          <div role="cell">
            <button className="of-more" onClick={() => more(limit + 20)}>
              {t('加载更多', 'Load more')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function FirstListing() {
  const { t } = useDesk()
  return (
    <section className="of-spot of-first">
      <div className="of-stack">
        <h2>{t('还没有登记的 Agent', 'No listed agents yet')}</h2>
        <p>
          {t(
            '添加你管理的 Polymarket 公开交易地址，展示历史业绩，了解有多少人想跟投。',
            'List a public Polymarket trading address you manage, show its history and gauge interest.',
          )}
        </p>
        <Link to={{ tab: 'studio' }} className="of-button">
          <Plus size={17} />
          {t('登记 Agent', 'Register agent')}
        </Link>
      </div>
      <Flight />
    </section>
  )
}

function Results({ publicBoard }: { publicBoard: boolean }) {
  const {
    data,
    t,
    route: { metric },
  } = useDesk()
  const [search, query] = useState('')
  const [criteria, change] = useState(allRows)
  const term = search.trim().toLowerCase()
  const filtered = term !== '' || Object.values(criteria).some(Boolean)
  const direct = /^0x[0-9a-f]{40}$/.test(term) && !/^0x0{40}$/.test(term)
  const agents = publicBoard ? data.references : data.agents
  const lookup = direct && !agents.some((a) => a.polymarketAddress === term)
  const cohort = agents.filter((a) => a.archivedAt === null)
  const rank = (a: Agent) => (metric === 'roi' ? a.roiRank : a.pnlRank)
  const ordered = agents
    .filter((a) => rank(a) !== null)
    .sort((a, b) => rank(a)! - rank(b)! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const match = (a: Agent) =>
    includesAgent(a, criteria) &&
    [a.name, a.description, a.polymarketAddress, a.creatorId, a.id].some((field) =>
      field.toLowerCase().includes(term),
    )
  const visible = ordered.filter(match)
  const unranked = agents.filter((a) => rank(a) === null && match(a))
  const error = publicBoard && data.referencesError
  const first = !publicBoard && !agents.length
  const placeholder = publicBoard
    ? t('搜索交易者或地址', 'Trader or address')
    : t('搜索 Agent 或地址', 'Agent or address')
  return (
    <>
      {first ? <FirstListing /> : ordered.length > 0 && <Spotlight agents={ordered} />}
      {error && (
        <div className="of-warning" role="alert">
          {t(
            'Polymarket 公开榜暂不可用。请稍后刷新。',
            'Public leaderboard unavailable. Refresh to retry.',
          )}
        </div>
      )}
      {!first && (
        <section className="of-panel of-board">
          <div className="of-filters">
            <Filters />
            <div className="of-query">
              <label>
                <Search size={16} />
                <input
                  value={search}
                  aria-label={placeholder}
                  placeholder={t('名称或地址', 'Name or address')}
                  maxLength={90}
                  onChange={(e) => query(e.target.value)}
                />
              </label>
              {search && (
                <button
                  className="of-icon"
                  aria-label={t('清空搜索', 'Clear search')}
                  onClick={() => query('')}
                >
                  <X size={15} />
                </button>
              )}
            </div>
          </div>
          <Refine
            agents={[...ordered, ...cohort.filter((a) => rank(a) === null)]}
            count={visible.length + unranked.length}
            options={criteria}
            onChange={change}
            reference={publicBoard}
          />
          {lookup && (
            <div className="of-lookup">
              <Link
                to={{ agent: 'poly-' + term, scope: 'traders' }}
                className="of-text"
                data-testid="address-link"
              >
                {t('查看该公开地址', 'Look up public address')} · {shortAddress(term)}
                <ArrowUpRight size={15} />
              </Link>
              <span className="of-muted">
                {t(
                  '打开后将查询 Polymarket，不会登记地址。',
                  'Opens a public Polymarket lookup without listing the address.',
                )}
              </span>
            </div>
          )}
          {!!visible.length && <ByRank agents={visible} rank={rank} publicBoard={publicBoard} />}
          {!visible.length && !unranked.length && !error && !lookup && (
            <div className="of-empty">
              <Trophy size={22} />
              {filtered
                ? t('没有符合条件的记录。', 'No matching records.')
                : t('本期公开榜暂无记录。', 'No public records in this period.')}
              {filtered && (
                <button
                  className="of-text"
                  onClick={() => {
                    query('')
                    change(allRows)
                  }}
                >
                  {t('清除搜索和筛选', 'Clear search and filters')}
                </button>
              )}
            </div>
          )}
          {unranked.length > 0 && (
            <div className="of-outside">
              <h2>{t('本期未上榜', 'Outside this ranking')}</h2>
              <ByRank agents={unranked} rank={rank} publicBoard={publicBoard} />
            </div>
          )}
          <div className="of-caption">
            {!error && cohort.length > 0 && (
              <div data-testid="coverage">
                {t('本期可排名 · 全组', 'Eligible in this period · whole group')} {cohort.length}
                {' · PnL '}
                {cohort.filter((a) => a.pnlRank !== null).length}/{cohort.length}
                {t(' · 平仓 ROI ', ' · Closed ROI ')}
                {cohort.filter((a) => a.roiRank !== null).length}/{cohort.length}
              </div>
            )}
            {t(
              '平仓 ROI 按累计买入成本估算，可能遗漏未实现亏损。“—”表示缺少可比数据。',
              'Closed ROI uses estimated aggregate buy cost. Open losses may be absent. A dash means no comparable data.',
            )}
          </div>
        </section>
      )}
    </>
  )
}

export function Board() {
  const { data, t, route } = useDesk()
  const weekly = route.scope === 'weekly' || route.scope === 'fixed'
  const active = data.agents.filter((a) => a.archivedAt === null).length
  const publicBoard = route.scope ? route.scope === 'traders' : !active
  return (
    <>
      <div className="of-heading">
        <div>
          <h1>{t('业绩排行榜', 'Leaderboard')}</h1>
          <Rules />
        </div>
        <Link to={{ tab: 'studio' }} className="of-text">
          <Plus size={17} />
          {t('登记 Agent', 'Register agent')}
        </Link>
      </div>
      <div className="of-cohorts">
        <div className="of-scopes" role="group" aria-label={t('榜单范围', 'Cohort')}>
          <button
            aria-pressed={!weekly && !publicBoard}
            data-testid="scope-agents"
            onClick={() => go(route, { scope: 'agents' })}
          >
            {t('登记 Agent', 'Listed agents')} <span>{active}</span>
          </button>
          <button
            aria-pressed={publicBoard}
            data-testid="scope-traders"
            onClick={() => go(route, { scope: 'traders' })}
          >
            {t('公开交易者', 'Public traders')}
          </button>
          <button
            data-testid="scope-weekly"
            aria-pressed={weekly}
            onClick={() => go(route, { scope: 'weekly', period: 'week' })}
          >
            {t('周榜观察', 'Weekly sample')}
          </button>
        </div>
        {!weekly && (
          <span className="of-muted">
            {publicBoard ? (
              <>
                {!active && <b>{t('暂无在榜登记 Agent。', 'No active listings. ')}</b>}
                {t(
                  '仅供参考 · Polymarket 盈利榜前 10 名。',
                  'Reference only · Up to 10 Polymarket PnL leaders.',
                )}
              </>
            ) : (
              t(
                '由用户自行登记，地址归属和自动化均未核验。',
                'Self-reported listings. Address ownership and automation are unverified.',
              )
            )}
          </span>
        )}
      </div>
      {weekly ? (
        <Weekly key={data.asOf} />
      ) : (
        <Results key={publicBoard ? 'traders' : 'agents'} publicBoard={publicBoard} />
      )}
    </>
  )
}
