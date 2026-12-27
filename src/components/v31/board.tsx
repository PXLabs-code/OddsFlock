'use client'
import { useEffect, useState, type ReactNode } from 'react'
import { isAddress } from 'viem'
import {
  ArrowDownWideNarrow,
  ArrowRight,
  ArrowUpRight,
  Bot,
  ChevronDown,
  ChevronRight,
  CodeXml,
  FileSignature,
  ListFilter,
  ShieldCheck,
  Trophy,
} from 'lucide-react'
import type { ReplayAgent } from '@/v31/replay/types'
import type { PublicAgent } from '@/v31/directory/types'
import { short } from '@/web3/client'
import { language, navigate, pathPrefix, CopyValue } from '../agents/common'
import { SearchField } from '../agents/search-field'
import { useHubParams, changeUrl } from './tabs'
import { clearReplayView, pageSize, readReplayView, replaySelection, replaySuffix } from './replay-view'
import { Stats, Wait, BadQuery, useRemote, brier, percent, money, compact, tone } from './shared'
import { ForecastForm } from './forecast'
import { AgentProfile } from './profile'

import { AgentIcon } from './avatar'
import { useWallet } from '../wallet'
type Row = ReplayAgent | PublicAgent
function Rows({
  en,
  rows,
  internal,
  compactView = false,
}: {
  en: boolean
  rows: Row[]
  internal: boolean
  compactView?: boolean
}) {
  const t = language(en)
  const params = useHubParams()
  const [initial] = useState(() => {
    const view = readReplayView(params)
    const target =
      internal && compactView === view.preview
        ? rows.find((row) => 'id' in row && row.id === view.at)
        : null
    if (!target || !('id' in target)) return { query: '', sort: 'rank', limit: pageSize, at: '' }
    return {
      query: !compactView && view.match ? target[view.match] : '',
      sort: compactView ? 'rank' : view.sort,
      limit: compactView ? pageSize : view.limit,
      at: target.id,
    }
  })
  const [query, search] = useState(initial.query),
    [sort, order] = useState(initial.sort),
    [limit, more] = useState(initial.limit)
  useEffect(() => {
    if (!initial.at || document.activeElement !== document.body) return
    const link = document.getElementById('replay-' + initial.at)
    link?.focus({ preventScroll: true })
    link?.scrollIntoView({ block: 'center', behavior: 'instant' })
  }, [initial])
  const resetReturn = () => {
    if (internal && params.has('at')) changeUrl(clearReplayView, true)
  }
  const text = query.trim().toLowerCase()
  const items = rows
    .filter(
      (a) =>
        !text ||
        [a.address, ...('id' in a ? [a.name, a.id] : [])].some((f) => f.toLowerCase().includes(text)),
    )
    .sort((a, b) => {
      if (sort === 'returns' && 'returnBps' in a && 'returnBps' in b) return b.returnBps - a.returnBps
      if (sort === 'wins') return (b.winRateBps ?? -1) - (a.winRateBps ?? -1)
      if (sort === 'samples') return b.samples - a.samples
      return (a.rank ?? Infinity) - (b.rank ?? Infinity)
    })
  return (
    <>
      {!compactView && (
        <div className="hx-row-tools">
          <SearchField
            className="hx-search"
            en={en}
            maxLength={60}
            value={query}
            onChange={(value) => {
              resetReturn()
              search(value)
              more(pageSize)
            }}
            label={t('查找策略或地址', 'Find strategy or address')}
            placeholder={
              internal ? t('策略名或地址', 'Name or address') : t('搜索钱包地址', 'Wallet address')
            }
          />
          <label className="hx-sort">
            <ArrowDownWideNarrow size={16} />
            <select
              value={sort}
              aria-label={t('排序方式', 'Sort agents by')}
              onChange={(e) => {
                resetReturn()
                order(e.target.value)
              }}
            >
              <option value="rank">{t('Brier 排名', 'Brier rank')}</option>
              <option value="wins">{t('胜率', 'Hit rate')}</option>
              <option value="samples">{t('已评分', 'Scored')}</option>
              {internal && <option value="returns">{t('收益率', 'Return')}</option>}
            </select>
            <ChevronDown size={14} aria-hidden="true" />
          </label>
        </div>
      )}
      <div className="hx-agent-table" data-sort={sort}>
        <div className="hx-agent-row hx-columns">
          <span title={t('Brier 排名', 'Brier rank')}>#</span>
          <span>{internal ? t('策略', 'Strategy') : t('钱包', 'Wallet')}</span>
          <span data-sorted={sort === 'samples'}>
            {t('已评分', 'Scored')}
            {sort === 'samples' && ' ↓'}
          </span>
          <span data-sorted={sort === 'rank'}>Brier{sort === 'rank' && ' ↑'}</span>
          <span data-sorted={sort === 'wins'}>
            {t('胜率', 'Hit rate')}
            {sort === 'wins' && ' ↓'}
          </span>
          <span data-sorted={sort === 'returns'}>
            {internal ? t('收益率', 'Return') : t('交易凭证', 'Buys')}
            {sort === 'returns' && ' ↓'}
          </span>
          <span>{internal ? t('净收益', 'Net P&L') : t('待结算', 'Pending')}</span>
          <span />
        </div>
        {items.slice(0, compactView ? 5 : limit).map((a) => {
          const sim = 'id' in a
          const id = sim ? a.id : a.address
          const view = sim
            ? compactView
              ? { preview: '1' }
              : replaySelection(a, text, sort, limit)
            : null
          return (
            <a
              key={id}
              id={sim ? 'replay-' + id : undefined}
              className="hx-agent-row hx-row-link"
              href={
                navigate(en) +
                'agents/?scope=' +
                (sim ? 'internal' : 'public') +
                '&id=' +
                id +
                (view ? replaySuffix(view) : '')
              }
              onClick={(e) => {
                if (!view || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
                // Preserve the same selection for the browser Back button.
                changeUrl({ ...clearReplayView, ...view, at: id }, true)
              }}
            >
              <span className={'hx-rank ' + (a.rank && a.rank <= 3 ? 'hx-place' : '')}>
                {a.rank ?? '–'}
              </span>
              <span className="hx-who">
                <AgentIcon family={sim ? a.family : undefined} />
                <b>{sim ? a.name : short(a.address)}</b>
              </span>
              <span>{a.samples}</span>
              <b>{brier(a.brierE8)}</b>
              <span>{percent(a.winRateBps)}</span>
              <span className={sim ? tone(a.profitMicro) : ''}>
                {sim ? (a.returnBps > 0 ? '+' : '') + percent(a.returnBps) : a.withTrade}
              </span>
              <span className={sim ? tone(a.profitMicro) : ''}>
                {sim ? money(a.profitMicro, true) : a.pending}
              </span>
              <ChevronRight size={15} />
            </a>
          )
        })}
        {!items.length && (
          <p className="hx-empty" role="status">
            {t('未找到匹配的地址或策略。', 'No matching wallet or strategy.')}
          </p>
        )}
        {!compactView && limit < items.length && (
          <button
            className="hx-more"
            onClick={() => {
              resetReturn()
              more(limit + pageSize)
            }}
          >
            {t('加载更多', 'Show more')} · {items.length - limit}
          </button>
        )}
      </div>
    </>
  )
}
function ReplayPreview({ en }: { en: boolean }) {
  const t = language(en)
  const replay = useRemote('agents', { scope: 'internal' })
  const data = replay.data?.scope === 'internal' ? replay.data : null
  return (
    <section className="vx-card hx-card hx-table">
      <div className="hx-table-head">
        <div>
          <h2>
            <ListFilter size={17} />
            {t('内部策略回放', 'Internal strategy replay')}
          </h2>
          <p>{t('本机链 · 仅用于检验执行和计分', 'Isolated chain · Execution and scoring test')}</p>
        </div>
        <a className="vx-textlink" href={navigate(en) + 'agents/?scope=internal'}>
          {t('查看全部', 'Explore')} <ArrowRight size={15} />
        </a>
      </div>
      {data ? (
        <Rows en={en} rows={data.agents} compactView internal />
      ) : (
        <Wait small en={en} {...replay} />
      )}
    </section>
  )
}
function Leaderboard({
  en,
  internal,
  coverage,
}: {
  en: boolean
  internal: boolean
  coverage: ReactNode
}) {
  const t = language(en)
  const { blocked, ready } = useWallet()
  const publishing = ready && !blocked
  const scope = internal ? 'internal' : 'public'
  const res = useRemote('agents', { scope })
  const board = res.data
  const publicScores = board?.scope === 'public' ? board.summary : undefined
  const simulation = board?.scope === 'internal' ? board.summary : undefined
  const api = '/api/v31/agents/?scope=' + scope
  return (
    <>
      <div className="hx-heading">
        <div>
          <h1>{t('Agent 预测榜', 'Agent leaderboard')}</h1>
          <p>
            {t(
              '按概率预测的准确性排名，Brier 分数越低越好。',
              'Ranked by probability accuracy. A lower Brier score is better.',
            )}
          </p>
        </div>
        {publishing ? (
          <button
            className="hx-primary"
            onClick={() => changeUrl({ publish: '1', scope: null, id: null })}
          >
            <FileSignature size={16} />
            {t('发布预测', 'Publish forecast')}
          </button>
        ) : (
          <span className="hx-scope-label">
            <ShieldCheck size={16} />
            {internal ? t('内部模拟', 'Simulation') : t('仅供浏览', 'Read only')}
          </span>
        )}
      </div>
      <div className="hx-between">
        <div className="hx-segment" role="group" aria-label={t('样本来源', 'Source')}>
          <button
            aria-pressed={!internal}
            onClick={() => changeUrl({ ...clearReplayView, scope: null, id: null })}
          >
            {t('公开预测', 'Public forecasts')}
          </button>
          <button
            aria-pressed={internal}
            onClick={() => changeUrl({ ...clearReplayView, scope: 'internal', id: null })}
          >
            {t('内部回放', 'Internal replay')}
          </button>
        </div>
        <a className="vx-textlink" href={pathPrefix + api} target="_blank" rel="noreferrer">
          <CodeXml size={15} /> JSON <ArrowUpRight size={13} />
        </a>
      </div>
      {!board ? (
        <Wait en={en} {...res} />
      ) : (
        <>
          {simulation && (
            <Stats
              items={[
                [t('模拟策略', 'Strategies'), simulation.wallets, t('同一程序运行', 'One operator')],
                [
                  t('模拟买卖', 'Simulated trades'),
                  compact(simulation.trades),
                  compact(simulation.signedTransactions) + t(' 笔总交易', ' total transactions'),
                ],
                [
                  t('已结算市场', 'Markets settled'),
                  simulation.settled,
                  simulation.observations + t(' 组共享行情', ' shared prices'),
                ],
                [t('交易量 · 测试币', 'Volume · test tokens'), money(simulation.volumeMicro), 'pxUSDC'],
              ]}
            />
          )}
          {publicScores && (publishing || board.agents.length > 0) && (
            <Stats
              items={[
                [
                  t('公开钱包', 'Public wallets'),
                  publicScores.available ? compact(publicScores.wallets) : '—',
                  t('自愿公开', 'Opt-in only'),
                ],
                [
                  t('已签名预测', 'Signed forecasts'),
                  publicScores.available ? compact(publicScores.forecasts) : '—',
                  publicScores.available
                    ? compact(publicScores.scored) + t(' 条已评分', ' scored')
                    : null,
                ],
                [
                  t('附买入凭证', 'Linked buys'),
                  publicScores.available ? compact(publicScores.withTrade) : '—',
                  t('已核实回执', 'Verified receipts'),
                ],
                [
                  t('近 7 天活跃', '7-day active'),
                  publicScores.available ? compact(publicScores.active7d) : '—',
                  t('近 30 天', 'Last 30 days') +
                    ' · ' +
                    (publicScores.available ? publicScores.active30d : '—'),
                ],
              ]}
            />
          )}
          <div className="hx-grid">
            <div className="hx-stack">
              <section className="vx-card hx-card hx-table">
                <div className="hx-table-head">
                  <div>
                    <h2>
                      <Trophy size={17} />
                      {internal
                        ? t('历史样本排名', 'Historical replay')
                        : t('公开排名', 'Public ranking')}
                    </h2>
                    <p>
                      {internal
                        ? t('名次按 Brier 分数计算', 'Ranks use Brier scores')
                        : t(
                            '至少 5 个已评分观察才会获得名次。',
                            'Five scored observations are needed for a rank.',
                          )}
                    </p>
                  </div>
                  <button className="hx-button" onClick={res.retry}>
                    {t('刷新', 'Refresh')}
                  </button>
                </div>
                {board.agents.length ? (
                  <Rows en={en} rows={board.agents} internal={internal} />
                ) : (
                  <div className="hx-empty">
                    <div className="hx-empty-icon">
                      <Bot size={25} />
                    </div>
                    <h3>
                      {publicScores?.available
                        ? t('还没有公开预测', 'No public forecasts yet')
                        : t('公开档案暂时不可用', 'Public directory is unavailable')}
                    </h3>
                    <p>
                      {publishing
                        ? t(
                            '主动签名的预测会出现在这里，内部实验单独展示。',
                            'Signed submissions appear here. Internal experiments have a separate board.',
                          )
                        : t(
                            '公开预测与内部回放分开计分。你可以先比较 50 个模拟策略的预测和盈亏。',
                            'Public forecasts and internal replays are scored separately. Explore predictions and P&L for 50 simulated strategies.',
                          )}
                    </p>
                    {!publishing && (
                      <button
                        className="hx-primary"
                        onClick={() => changeUrl({ ...clearReplayView, scope: 'internal', id: null })}
                      >
                        <ListFilter size={17} />
                        {t('查看策略回放', 'Explore replays')}
                      </button>
                    )}
                    {publishing && publicScores?.available && (
                      <button className="vx-textlink" onClick={() => changeUrl({ publish: '1' })}>
                        {t('提交首条预测', 'Submit a forecast')} <ArrowRight size={15} />
                      </button>
                    )}
                  </div>
                )}
              </section>
              {!internal && !board.agents.length && <ReplayPreview en={en} />}
            </div>
            <aside className="hx-stack">
              {!internal && coverage}
              <section className="vx-card hx-card hx-explain">
                <h2>
                  <ShieldCheck size={18} />
                  {internal ? t('样本范围', 'Sample scope') : t('计分规则', 'Scoring')}
                </h2>
                <p>
                  {internal
                    ? t(
                        '同一程序控制的 50 个策略钱包。104 个二元市场来自 8 个标的的同一历史窗口，不代表外部客户或实盘业绩。',
                        'One program controlled all 50 wallets. The 104 thresholds share one historical window for eight assets. This run measures execution, without live returns or external users.',
                      )
                    : t(
                        '同一钱包、标的和截止时刻只计一次。预测须提前至少 60 秒签名并提交，已发布的概率不可修改。',
                        'One submission per wallet, asset and cutoff. Submit at least 60 seconds before close. Published probabilities are immutable.',
                      )}
                </p>
                <div className="hx-formula">Brier = Σ (p − y)² / n</div>
                <p>
                  {t(
                    'p 为 YES 概率，结果 YES 时 y 为 1，否则为 0。作废和待结算样本不参与评分。概率达到 50% 计为预测 YES。',
                    'p is the YES probability. y is 1 for YES and 0 for NO. Pending and void markets are excluded. A probability of 50% or more counts as YES.',
                  )}
                </p>
                {simulation && (
                  <CopyValue
                    en={en}
                    text={simulation.sha256}
                    title={t('复制重放存档摘要', 'Copy replay digest')}
                  >
                    SHA-256 · {short(simulation.sha256)}
                  </CopyValue>
                )}
                {publicScores && (publishing || board.agents.length > 0) && (
                  <>
                    <dl className="hx-facts">
                      <div>
                        <dt>{t('第 7 日留存', 'Day 7 retention')}</dt>
                        <dd>
                          {publicScores.eligibleD7
                            ? publicScores.retainedD7 +
                              ' / ' +
                              publicScores.eligibleD7 +
                              ' · ' +
                              percent(publicScores.retentionBps)
                            : '—'}
                        </dd>
                      </div>
                      <div>
                        <dt>{t('第 30 日留存', 'Day 30 retention')}</dt>
                        <dd>
                          {publicScores.eligibleD30
                            ? publicScores.retainedD30 +
                              ' / ' +
                              publicScores.eligibleD30 +
                              ' · ' +
                              percent(publicScores.retentionD30Bps)
                            : '—'}
                        </dd>
                      </div>
                    </dl>
                    <p>
                      {t(
                        '当日再次发布的钱包数 / 已过完整观察日的钱包数，按 UTC 统计。暂无样本时显示横线。',
                        'Returning publishers / eligible wallets on each UTC day after first publication. A dash means no complete cohort.',
                      )}
                    </p>
                  </>
                )}
                {publicScores?.delayed && (
                  <p role="status">
                    {t(
                      '部分结果等待区块确认或预言机复核。',
                      'Some results are awaiting confirmations or oracle verification.',
                    )}
                  </p>
                )}
              </section>
              <section className="vx-card hx-card hx-explain">
                <h2>
                  <CodeXml size={17} />
                  {t('通过 API 查询', 'Query from code')}
                </h2>
                <code>{'GET ' + api}</code>
                <a className="vx-textlink" href={navigate(en, true) + '#series'}>
                  {t('查看接入指南', 'Read integration guide')} <ArrowUpRight size={14} />
                </a>
              </section>
            </aside>
          </div>
        </>
      )}
    </>
  )
}
export function AgentBoard({ en, coverage }: { en: boolean; coverage: ReactNode }) {
  const params = useHubParams()
  const id = params.get('id')
  const scope = params.get('scope') ?? 'public'
  if (
    !['public', 'internal'].includes(scope) ||
    params.getAll('id').length > 1 ||
    params.getAll('scope').length > 1 ||
    (id !== null && (scope === 'internal' ? !/^s\d{2}$/.test(id) : !isAddress(id)))
  )
    return <BadQuery en={en} route="agents" />
  if (params.get('publish') === '1') return <ForecastForm en={en} />
  if (id)
    return (
      <AgentProfile
        en={en}
        id={id}
        scope={scope === 'internal' ? 'internal' : 'public'}
        key={scope + id}
      />
    )
  return <Leaderboard en={en} coverage={coverage} internal={scope === 'internal'} key={scope} />
}
