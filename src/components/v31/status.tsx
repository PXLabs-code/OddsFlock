'use client'
import { useState } from 'react'
import { evidencePath, verifiedSnapshot } from '@/v31/verified'
import { archiveState, settlementMetrics } from '@/v31/verified/metrics'
import type { V3Block } from '@/v3/types'
import {
  Activity,
  ArrowDown,
  ArrowUpRight,
  Blocks,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CodeXml,
  RefreshCw,
  Server,
  ShieldCheck,
} from 'lucide-react'
import { seriesBook, seriesBySlug, seriesPath, type MarketSeries } from '@/v31/series/registry'
import { pendingWindow } from '@/v31/keeper/window'
import type { KeeperMarket, KeeperStage } from '@/v31/keeper/status'
import { short } from '@/web3/client'
import { CopyValue, language, navigate, pathPrefix } from '../agents/common'
import { marketUrl, verifyUrl, usd, utc } from '../v3/format'
import { seriesName } from '../v3/series'
import { BadQuery, ChooseSeries, Stats, Wait, compact, useRemote } from './shared'
import { useHubParams } from './tabs'

const labels: Record<KeeperStage, [string, string]> = {
  open: ['交易中', 'Open'],
  waiting: ['等待收盘确认', 'Waiting'],
  eligible: ['可核验价格', 'Check prices'],
  shared: ['可复用价格', 'Price locked'],
  resolved: ['已结算', 'Settled'],
  void: ['已作废', 'Void'],
  voidable: ['可作废', 'Voidable'],
}
const archiveLabels = {
  outside: ['本次范围外', 'Outside this release'],
  pending: ['暂无已核验回执', 'No verified receipt yet'],
  failed: ['交易已回滚', 'Reverted transaction'],
  verified: ['回执与链上一致', 'Receipt matches chain'],
  voided: ['已核实作废', 'Void confirmed'],
  mismatch: ['与当前区块不符', 'Block mismatch'],
} as const
function WindowTime({ time, label }: { time: number; label: string }) {
  // This component renders only after the verified client read. Keep both
  // calendar dates visible even when they straddle a local day boundary.
  const d = new Date(time * 1000)
  const two = (n: number) => String(n).padStart(2, '0')
  const local =
    two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes())
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        <time dateTime={d.toISOString()}>{local}</time>
        <span>{utc(time)} UTC</span>
      </dd>
    </div>
  )
}
function WindowSummary({ markets, en }: { markets: KeeperMarket[]; en: boolean }) {
  const t = language(en)
  const w = pendingWindow(markets)
  const totals = verifiedSnapshot.totals
  const stage = !w
    ? t('本系列已结束', 'Series ended')
    : w.state === 'mixed'
      ? t('待处理', 'Pending')
      : w.state === 'waiting'
        ? t('等待核价', 'Waiting for prices')
        : labels[w.state][Number(en)]
  return (
    <div className="hx-next-window">
      <div className="hx-between">
        <strong>
          <CalendarClock size={15} />
          {stage}
          {w && (
            <span>
              {t('本批已结束 ', 'Final ')}
              {w.ended}/{w.total}
            </span>
          )}
        </strong>
        <a className="vx-textlink" href="#settlement-archive">
          {t('版本回执', 'Archive')} {totals.confirmed}/{totals.expected}
          <ArrowDown size={13} />
        </a>
      </div>
      {w && (
        <dl>
          <WindowTime time={w.closesAt} label={t('交易截止 · 本地', 'Cutoff · local')} />
          <WindowTime time={w.eligibleAt} label={t('最早核价 · 本地', 'First check · local')} />
        </dl>
      )}
    </div>
  )
}
function MarketStatus({
  en,
  slug,
  m,
  block,
}: {
  en: boolean
  slug: string
  m: KeeperMarket
  block: V3Block
}) {
  const t = language(en)
  const label = labels[m.state]?.[Number(en)] ?? '—'
  const href = pathPrefix + seriesPath(slug)
  const row = verifiedSnapshot.series
    .find((s) => s.slug === slug && s.contract === seriesBySlug(slug)?.net.address)
    ?.markets.find((r) => r.marketId === m.marketId)
  const state = archiveState(row, m, block)
  const verified = !!row && (state === 'verified' || state === 'voided')
  return (
    <details className="hx-disclose">
      <summary className="hx-status-row">
        <span>#{m.marketId}</span>
        <b>
          {m.asset} ≥ {usd(m.targetE8)}
        </b>
        <span>{utc(m.closesAt)}</span>
        <span className={'hx-phase hx-phase-' + m.state}>
          {m.result && m.result !== 'VOID' ? label + ' · ' + m.result : label}
        </span>
        <ChevronDown size={14} />
      </summary>
      <div className="hx-subfacts">
        <dl className="hx-facts">
          <div>
            <dt>{t('价格观测', 'Price observation')}</dt>
            <dd>{utc(m.candleEndsAt, true)} UTC</dd>
          </div>
          <div>
            <dt>{t('最早核实', 'Earliest check')}</dt>
            <dd>{utc(m.eligibleAt, true)} UTC</dd>
          </div>
          <div>
            <dt>{t('首次报价期限', 'First lock deadline')}</dt>
            <dd>{utc(m.submitBefore, true)} UTC</dd>
          </div>
          <div>
            <dt>{t('版本归档', 'Release archive')}</dt>
            <dd className={state === 'mismatch' ? 'hx-loss' : undefined}>
              {archiveLabels[state][en ? 1 : 0]}
            </dd>
          </div>
          {verified && (
            <>
              <div>
                <dt>{t('确认区块', 'Confirmed block')}</dt>
                <dd>
                  #{row.block} · {utc(row.confirmedAt!, true)} UTC
                </dd>
              </div>
              {state === 'verified' && (
                <div>
                  <dt>{t('可签发至入块', 'Eligibility to inclusion')}</dt>
                  <dd>{row.delaySeconds} s</dd>
                </div>
              )}
            </>
          )}
          {!!m.sourceMarketId && (
            <>
              <div>
                <dt>{t('锁定价格', 'Locked price')}</dt>
                <dd>
                  {usd(m.priceE8)} · #{m.sourceMarketId}
                </dd>
              </div>
              <div>
                <dt>{t('证明摘要', 'Proof hash')}</dt>
                <dd>
                  <CopyValue en={en} text={m.proofHash}>
                    {short(m.proofHash)}
                  </CopyValue>
                </dd>
              </div>
            </>
          )}
        </dl>
        <div className="hx-row-links">
          <a className="vx-textlink" href={marketUrl(m.marketId, en, slug)}>
            {t('查看市场', 'View market')}
            <ChevronRight size={14} />
          </a>
          <a
            className="vx-textlink"
            href={href + 'oracle/?marketId=' + m.marketId}
            target="_blank"
            rel="noreferrer"
          >
            {t('预言机', 'Oracle')} <ArrowUpRight size={14} />
          </a>
          {verified && (
            <a href={verifyUrl(row.hash!, en, slug)} className="vx-textlink">
              {t('核验回执', 'Verify receipt')} · {short(row.hash!)} <ChevronRight size={14} />
            </a>
          )}
          {m.state === 'resolved' && (
            <a
              className="vx-textlink"
              href={href + 'recheck/?marketId=' + m.marketId}
              target="_blank"
              rel="noreferrer"
            >
              {t('复查价格', 'Recheck')} <ArrowUpRight size={14} />
            </a>
          )}
        </div>
      </div>
    </details>
  )
}
function Traffic({ en }: { en: boolean }) {
  const t = language(en)
  const res = useRemote('activity', {}, 60000)
  const [active, hover] = useState<number>()
  const d = res.data
  const days = d
    ? Array.from({ length: 30 }, (_, i) => {
        const day = d.from + i * 86400
        return { day, row: d.days.find((f) => f.day === day) }
      })
    : []
  const max = Math.max(1, ...days.map((s) => s.row?.requests ?? 0))
  const point = days[active ?? 29],
    row = point?.row
  return (
    <section className="vx-card hx-card hx-explain">
      <div className="hx-between">
        <h2>
          <Server size={17} />
          {t('API 服务记录', 'API traffic')}
        </h2>
        <a
          className="vx-textlink"
          href={pathPrefix + '/api/v31/activity/'}
          target="_blank"
          rel="noreferrer"
        >
          JSON <ArrowUpRight size={13} />
        </a>
      </div>
      {!d ? (
        <Wait en={en} {...res} small />
      ) : !d.available ? (
        <p>{t('当前环境未接入计数存储。', 'No counters in this environment.')}</p>
      ) : (
        <>
          <strong className="hx-number">
            {compact(d.totals.requests)}{' '}
            <small>{t('次请求 · 近 30 个 UTC 日期', 'requests · last 30 UTC dates')}</small>
          </strong>
          <div
            className="hx-buckets"
            onMouseLeave={() => hover(undefined)}
            role="group"
            aria-label={t('每日 HTTP 请求量', 'Daily HTTP responses')}
          >
            {days.map(({ day, row }, i) => (
              <button
                key={day}
                className={
                  (row?.serverErrors ? 'hx-incident ' : '') + (i === (active ?? 29) ? 'hx-focus' : '')
                }
                aria-label={
                  utc(day, true).slice(0, 10) +
                  ' · ' +
                  (row ? compact(row.requests) : t('无记录', 'No observations'))
                }
                onFocus={() => hover(i)}
                onBlur={() => hover(undefined)}
                onPointerEnter={() => hover(i)}
                onClick={() => hover(i)}
              >
                <i style={{ height: row ? Math.max(8, (row.requests / max) * 100) + '%' : '3px' }} />
              </button>
            ))}
          </div>
          <div className="hx-between hx-traffic-read">
            <span>{utc(point.day, true).slice(0, 10)}</span>
            <b>
              {row
                ? compact(row.requests) + t(' 次 · 5xx ', ' · 5xx ') + row.serverErrors
                : t('无记录', 'No observations')}
            </b>
          </div>
          <dl className="hx-facts">
            <div>
              <dt>HTTP 2xx</dt>
              <dd>{compact(d.totals.succeeded)}</dd>
            </div>
            <div>
              <dt>HTTP 4xx / 5xx</dt>
              <dd>
                {compact(d.totals.clientErrors)} / {compact(d.totals.serverErrors)}
              </dd>
            </div>
            <div>
              <dt>{t('限流', 'Rate limited')} · 429</dt>
              <dd>{d.totals.rateLimited}</dd>
            </div>
            <div>
              <dt>{t('平均处理时间', 'Mean duration')}</dt>
              <dd>
                {d.totals.requests ? Math.round(d.totals.durationMs / d.totals.requests) + ' ms' : '—'}
              </dd>
            </div>
          </dl>
          <p>
            {t(
              '按 HTTP 响应统计，含内部检查。空白日期没有记录，无法据此推断可用率、用户数或交易数。',
              'HTTP responses include internal checks. Empty dates have no observations. These data cannot establish uptime, user counts or trades.',
            )}
          </p>
        </>
      )}
    </section>
  )
}

function AuditRecord({ en }: { en: boolean }) {
  const t = language(en)
  const { totals: x, asOf, rolls } = verifiedSnapshot
  const latency = settlementMetrics(verifiedSnapshot)
  return (
    <section id="settlement-archive" tabIndex={-1} className="vx-card hx-card hx-explain">
      <div className="hx-between">
        <h2>
          <CircleCheck size={17} />
          {t('结算验收记录', 'Settlement receipts')}
        </h2>
        <a href={pathPrefix + evidencePath} className="vx-textlink" target="_blank" rel="noreferrer">
          JSON
          <ArrowUpRight size={13} />
        </a>
      </div>
      <div className="hx-ledger">
        <strong>
          {compact(x.confirmed)} <small>/ {compact(x.expected)}</small>
        </strong>
        <span>{t('已验证 · 跨系列', 'Verified across series')}</span>
      </div>
      <progress
        value={x.confirmed}
        max={Math.max(1, x.expected)}
        aria-label={t('已核实结算', 'Verified settlements')}
      />
      <dl className="hx-facts">
        <div>
          <dt>{t('合约首次锁价', 'First price locks')}</dt>
          <dd>{x.first}</dd>
        </div>
        <div>
          <dt>{t('复用锁价', 'Shared prices')}</dt>
          <dd>{x.shared}</dd>
        </div>
        <div>
          <dt>{t('标的与截止时间组合', 'Distinct asset cutoffs')}</dt>
          <dd>{latency.assetCutoffs}</dd>
        </div>
        <div>
          <dt>{t('入块用时 P50 / P95', 'Inclusion P50 / P95')}</dt>
          <dd>{latency.delaySamples ? latency.p50Seconds + ' / ' + latency.p95Seconds + ' s' : '—'}</dd>
        </div>
        <div>
          <dt>{t('未观察', 'Unobserved')}</dt>
          <dd>{x.unobserved}</dd>
        </div>
        <div>
          <dt>{t('作废 / 失败', 'Void / failed')}</dt>
          <dd>
            {x.voided} / {x.failed}
          </dd>
        </div>
        <div>
          <dt>{t('续期批次', 'New batches')}</dt>
          <dd>{rolls.length}</dd>
        </div>
      </dl>
      {rolls.map((r) => (
        <a key={r.slug} className="vx-textlink" href={navigate(en) + 'status/?series=' + r.slug}>
          {r.slug} <ChevronRight size={14} />
        </a>
      ))}
      <p>
        {asOf ? t('最近核验区块时间', 'Last verified block') + ' · ' + utc(asOf, true) + ' UTC. ' : ''}
        {t(
          '仅计本轮已复核的测试回执。用时从允许签发到交易入块，仅含 YES 或 NO 结算。归档随版本更新。',
          'Only verified test receipts count. Delays run from reporting eligibility to block inclusion for YES and NO results. The archive updates with releases.',
        )}
      </p>
    </section>
  )
}
function StatusList({ en, series }: { en: boolean; series: MarketSeries }) {
  const { slug, net } = series
  const t = language(en)
  const state = useRemote('status', { series: slug }, 45000)
  const [filter, select] = useState('all'),
    [limit, more] = useState(12)
  const status = state.data
  if (!status)
    return (
      <div className="hx-grid">
        <div className="hx-stack">
          <Wait en={en} {...state} />
          {state.failed && (
            <section className="vx-card hx-card hx-explain">
              <h2>
                <Blocks size={17} />
                {t('实时状态不可用', 'Live status unavailable')}
              </h2>
              <p>
                {t(
                  '仍可查看已发布的结算回执。请等实时区块恢复后再核对当前市场或发起交易。',
                  'The release archive is still available. Wait for a verified live block before acting on a market.',
                )}
              </p>
            </section>
          )}
        </div>
        <AuditRecord en={en} />
      </div>
    )
  const { counts: c, block, markets } = status
  const rows = markets.filter(
    (m) =>
      filter === 'all' ||
      (filter === 'settled'
        ? !!m.result
        : filter === 'open'
          ? m.state === 'open'
          : !m.result && m.state !== 'open'),
  )
  const pending = c.eligible + c.shared + c.voidable
  const choices = [
    ['all', t('全部', 'All')],
    ['open', t('交易中', 'Open')],
    ['pending', t('待结算', 'Pending')],
    ['settled', t('已结束', 'Final')],
  ]
  return (
    <>
      <Stats
        items={[
          [t('交易中', 'Trading'), c.open, t('系列市场', 'Series markets') + ' · ' + markets.length],
          [
            t('等待价格确认', 'Waiting for price'),
            c.waiting,
            t('收盘后延迟', 'Reporting delay') + ' · ' + status.reporterDelay + ' s',
          ],
          [t('到期可处理', 'Due for review'), pending, t('含可作废', 'Voidable') + ' · ' + c.voidable],
          [t('已结算', 'Settled'), c.resolved, t('已作废', 'Voided') + ' · ' + c.void],
        ]}
      />
      <div className="hx-grid">
        <div className="hx-stack">
          <section className="vx-card hx-card hx-table">
            <div className="hx-table-head">
              <div>
                <h2>
                  <Blocks size={17} />
                  {seriesName(series, en)}
                </h2>
                <p>
                  #{compact(Number(block.height))} · {utc(block.time, true)} UTC
                </p>
              </div>
              <button className="hx-button" onClick={state.retry}>
                <RefreshCw size={14} />
                {t('刷新', 'Refresh')}
              </button>
            </div>
            <WindowSummary en={en} markets={markets} />
            <div className="hx-row-tools hx-status-tabs">
              {choices.map(([value, label]) => (
                <button
                  key={value}
                  aria-pressed={filter === value}
                  onClick={() => {
                    select(value)
                    more(12)
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="hx-status-row hx-columns">
              <span>ID</span>
              <span>{t('市场与目标价', 'Market & strike')}</span>
              <span>{t('截止', 'Closes')} · UTC</span>
              <span>{t('链上状态', 'On-chain state')}</span>
              <span />
            </div>
            {rows.slice(0, limit).map((m) => (
              <MarketStatus key={m.marketId} m={m} slug={slug} block={block} en={en} />
            ))}
            {!rows.length && (
              <p className="hx-empty">
                {t('当前系列暂无该状态的市场。', 'No markets in this state for this series.')}
              </p>
            )}
            {limit < rows.length && (
              <button className="hx-more" onClick={() => more(limit + 15)}>
                {t('查看更多', 'Show more')} · {rows.length - limit}
              </button>
            )}
            <div className="hx-table-foot">
              <Activity size={15} />
              {t(
                '约每 45 秒重新读取。到期并不保证已取得有效价格。',
                'Checks about every 45 seconds. A price may be unavailable after a deadline.',
              )}
            </div>
          </section>
          <section className="vx-card hx-card hx-explain">
            <h2>
              <CalendarClock size={18} />
              {t('验证与结算', 'Verification & settlement')}
            </h2>
            <p>
              {t(
                '首次结算采用截止时点起第一根完整美元 1 分钟 K 线的收盘价。Coinbase Exchange、Bitstamp 和 Crypto.com Exchange 三份价格一致性通过后，由单个测试报告者签名。链上取中位数。',
                'The first settlement uses the USD close of the first full minute from cutoff. One test reporter signs three checked quotes from Coinbase Exchange, Bitstamp and Crypto.com Exchange. The contract uses their median.',
              )}
            </p>
            <p>
              {t(
                '同合约、同标的、同一截止时间会复用链上已锁定价格。若 24 小时内未锁定，方可提交作废交易。',
                'The same contract, asset and cutoff share a locked price. A market can be voided if no price was locked within 24 hours.',
              )}
            </p>
            <a className="vx-textlink" href={navigate(en, true) + '#safety'}>
              {t('核对风险说明', 'Review risks')} <ArrowUpRight size={14} />
            </a>
          </section>
        </div>
        <aside className="hx-stack">
          <section className="vx-card hx-card hx-explain">
            <h2>
              <ShieldCheck size={17} />
              {t('合约校验', 'Contract identity')}
            </h2>
            <dl className="hx-facts">
              <div>
                <dt>{t('网络', 'Network')}</dt>
                <dd>Base Vibenet</dd>
              </div>
              <div>
                <dt>{t('市场合约', 'Market')}</dt>
                <dd>
                  <CopyValue en={en} text={net.address}>
                    {short(net.address)}
                  </CopyValue>
                </dd>
              </div>
              <div>
                <dt>{t('预言机', 'Oracle')}</dt>
                <dd>
                  <CopyValue en={en} text={net.oracle}>
                    {short(net.oracle)}
                  </CopyValue>
                </dd>
              </div>
              <div>
                <dt>{t('报告者', 'Reporter')}</dt>
                <dd>
                  <CopyValue en={en} text={net.signer}>
                    {short(net.signer)}
                  </CopyValue>
                </dd>
              </div>
              <div>
                <dt>{t('部署区块', 'Deployed')}</dt>
                <dd>#{compact(Number(net.block))}</dd>
              </div>
            </dl>
            <a
              className="vx-textlink"
              href={pathPrefix + seriesPath(slug) + 'contract/'}
              target="_blank"
              rel="noreferrer"
            >
              <CodeXml size={16} /> ABI · JSON <ArrowUpRight size={14} />
            </a>
          </section>
          <AuditRecord en={en} />
          <Traffic en={en} />
        </aside>
      </div>
    </>
  )
}
export function SettlementStatus({ en }: { en: boolean }) {
  const t = language(en)
  const params = useHubParams()
  const series = seriesBySlug(params.get('series') ?? 'v3')
  if (!series || params.getAll('series').length > 1) return <BadQuery en={en} route="status" />
  return (
    <>
      <div className="hx-heading">
        <div>
          <h1>{t('结算与服务状态', 'Settlement monitor')}</h1>
          <p>
            {seriesBook.length} {t('个已核验系列', 'pinned series')} ·{' '}
            {seriesBook.reduce((n, s) => n + s.catalogue.length, 0)}{' '}
            {t('个已发布市场', 'published markets')}
          </p>
          <a className="vx-textlink" href={navigate(en) + 'testing/'}>
            {t('5 分钟测试控制台', '5-minute test console')} <ChevronRight size={14} />
          </a>
        </div>
        <ChooseSeries en={en} slug={series.slug} />
      </div>
      <StatusList en={en} series={series} key={series.slug} />
      <a
        className="hx-all-series"
        href={pathPrefix + '/api/v31/series/'}
        target="_blank"
        rel="noreferrer"
      >
        <CircleCheck size={16} />
        {t('查看所有已发布的合约和批次', 'Inspect all published contracts and batches')}{' '}
        <ArrowUpRight size={13} />
      </a>
    </>
  )
}
