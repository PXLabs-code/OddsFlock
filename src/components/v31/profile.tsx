'use client'
import { useState, type PointerEvent } from 'react'
import {
  ArrowLeft,
  ArrowUpRight,
  BadgeCheck,
  ChevronDown,
  ExternalLink,
  Fingerprint,
  LineChart,
  ListChecks,
} from 'lucide-react'
import {
  verifyForecast,
  type AgentScope,
  type PublicPrediction,
  type PublicProfile,
} from '../../../packages/agent-client/v3'
import type { ReplayAgentDetail, ReplayMarket } from '@/v31/replay/types'
import { short } from '@/web3/client'
import { language, navigate, pathPrefix, CopyValue } from '../agents/common'
import { usd, utc, marketUrl, verifyUrl } from '../v3/format'
import { Stats, Wait, useRemote, brier, percent, money, tone } from './shared'
import { AgentIcon } from './avatar'
import { useHubParams } from './tabs'
import { replayBack } from './replay-view'

function Curve({ agent, en }: { agent: ReplayAgentDetail; en: boolean }) {
  const t = language(en)
  const [index, move] = useState<number>()
  const values = agent.curveMicro.map((v) => Number(v) / 1e6)
  const low = Math.min(...values, 0),
    high = Math.max(...values, 0),
    last = values.length - 1
  const x = (i: number) => 5 + (i / Math.max(1, last)) * 700
  const y = (v: number) => 16 + ((high - v) / Math.max(0.001, high - low)) * 158
  const at = index === undefined ? last : Math.min(index, last)
  const path = values.map((v, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(v).toFixed(1)).join('')
  const inspect = (event: PointerEvent<HTMLDivElement>) => {
    const r = event.currentTarget.getBoundingClientRect()
    const x = ((event.clientX - r.left) / r.width) * 710
    move(Math.round(Math.min(1, Math.max(0, (x - 5) / 700)) * last))
  }
  return (
    <section className="vx-card hx-card hx-explain hx-curve">
      <div className="hx-between">
        <h2>
          <LineChart size={18} />
          {t('累计已结盈亏', 'Realized P&L')}
        </h2>
        <span>
          {t('领取顺序', 'Claim order')} · {at}/{last}
        </span>
      </div>
      <strong className={tone(agent.curveMicro[at])}>
        {money(agent.curveMicro[at], true)} <small>pxUSDC</small>
      </strong>
      <div
        role="slider"
        tabIndex={0}
        aria-label={t('用方向键查看累计盈亏', 'Use arrow keys to inspect P&L')}
        aria-valuenow={at}
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuetext={money(agent.curveMicro[at]) + ' pxUSDC'}
        onKeyDown={(e) => {
          const p =
            e.key === 'ArrowLeft' || e.key === 'ArrowDown'
              ? at - 1
              : e.key === 'ArrowRight' || e.key === 'ArrowUp'
                ? at + 1
                : e.key === 'Home'
                  ? 0
                  : e.key === 'End'
                    ? last
                    : null
          if (p === null) return
          e.preventDefault()
          move(Math.max(0, Math.min(last, p)))
        }}
        onPointerDown={inspect}
        onPointerMove={inspect}
        onPointerCancel={() => move(undefined)}
        onPointerLeave={(e) => {
          // A tap ends with pointerleave. Keep its value readable after lift.
          if (e.pointerType !== 'touch') move(undefined)
        }}
        onBlur={() => move(undefined)}
      >
        <svg viewBox="0 0 710 190" preserveAspectRatio="none" aria-hidden="true" className="hx-chart">
          {[16, 55, 94, 133, 174].map((n) => (
            <path key={n} d={'M5 ' + n + 'H705'} stroke="var(--line)" strokeDasharray="3 4" />
          ))}
          <path d={'M5 ' + y(0) + 'H705'} stroke="var(--hint)" strokeDasharray="5 4" />
          <path d={path + 'L705 180H5Z'} fill="var(--blue)" opacity=".045" />
          <path
            d={path}
            fill="none"
            stroke="var(--blue)"
            strokeWidth="2"
            vectorEffect="non-scaling-stroke"
          />
          <path d={'M' + x(at) + ' 5V182'} stroke="var(--hint)" strokeDasharray="4 3" />
        </svg>
        <i style={{ left: (x(at) / 710) * 100 + '%', top: (y(values[at]) / 190) * 100 + '%' }} />
      </div>
      <div className="hx-curve-axis">
        {[0, 0.25, 0.5, 0.75, 1].map((v) => (
          <span key={v}>{Math.round(last * v)}</span>
        ))}
      </div>
      <p>
        {t(
          '本机链历史回放，按每个市场最终领取顺序累计，不含测试 ETH 网络费。',
          'Historical local replay in claim order. Excludes test ETH gas.',
        )}
      </p>
    </section>
  )
}
function HashLine({ label, value, en }: { label: string; value: string; en: boolean }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        <CopyValue en={en} text={value} title={(en ? 'Copy ' : '复制') + label}>
          {short(value)}
        </CopyValue>
      </dd>
    </div>
  )
}
function ReplayForecasts({
  en,
  agent,
  markets,
}: {
  en: boolean
  agent: ReplayAgentDetail
  markets: ReplayMarket[]
}) {
  const t = language(en)
  const [asset, filter] = useState(''),
    [limit, more] = useState(10)
  const filtered = agent.predictions.filter(
    (p) => markets[p.index] && (!asset || markets[p.index].asset === asset),
  )
  return (
    <section className="vx-card hx-card hx-table">
      <div className="hx-table-head">
        <h2>
          <ListChecks size={17} />
          {t('逐笔预测', 'Predictions')} · {filtered.length}
        </h2>
        <label className="hx-picker hx-narrow">
          <select
            value={asset}
            aria-label={t('按资产筛选', 'Filter by asset')}
            onChange={(e) => {
              filter(e.target.value)
              more(10)
            }}
          >
            <option value="">{t('全部标的', 'All assets')}</option>
            {[...new Set(markets.map((m) => m.asset))].map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
          <ChevronDown size={15} />
        </label>
      </div>
      <div className="hx-replay-row hx-columns">
        <span>{t('目标价格', 'Strike')}</span>
        <span>YES</span>
        <span>{t('结果', 'Result')}</span>
        <span>{t('盈亏', 'P&L')}</span>
        <span />
      </div>
      {filtered.slice(0, limit).map((p) => {
        const m = markets[p.index]
        return (
          <details key={p.index} className="hx-disclose">
            <summary className="hx-replay-row">
              <b>
                {m.asset} ≥ {usd(m.targetE8)}
              </b>
              <span>{percent(p.yesBps)}</span>
              <b className={m.result === 'YES' ? 'hx-profit' : 'hx-loss'}>{m.result}</b>
              <span className={tone(p.profitMicro)}>{money(p.profitMicro, true)}</span>
              <ChevronDown size={15} />
            </summary>
            <dl className="hx-facts hx-subfacts">
              <div>
                <dt>{t('历史收盘', 'Historical close')}</dt>
                <dd>
                  {usd(m.priceE8)} · {utc(m.observedAt, true)} UTC
                </dd>
              </div>
              <HashLine
                en={en}
                label={t('本机合约', 'Local contract') + ' #' + m.marketId}
                value={m.contract}
              />
              <HashLine en={en} label={t('买入交易', 'Buy')} value={p.buyHash} />
              <HashLine en={en} label={t('卖出交易', 'Sell')} value={p.sellHash} />
              <HashLine en={en} label={t('结算交易', 'Settlement')} value={m.settleHash} />
              <HashLine en={en} label={t('领取交易', 'Claim')} value={p.claimHash} />
            </dl>
          </details>
        )
      })}
      {limit < filtered.length && (
        <button className="hx-more" onClick={() => more(limit + 15)}>
          {t('查看更多', 'Show more')} · {filtered.length - limit}
        </button>
      )}
    </section>
  )
}

function PublicRow({ en, agent, row }: { en: boolean; agent: PublicProfile; row: PublicPrediction }) {
  const t = language(en)
  const [check, state] = useState<'ready' | 'ok' | 'invalid' | 'pending'>('ready')
  return (
    <article className="hx-public-row">
      <div className="hx-between">
        <a className="vx-textlink" href={marketUrl(row.marketId, en, row.series)}>
          {row.asset} ≥ {usd(row.targetE8)}
          <ExternalLink size={14} />
        </a>
        <b>YES {percent(row.yesBps)}</b>
      </div>
      <p>
        {t('提交', 'Submitted')} {utc(row.submittedAt, true)} UTC · {row.series} #{row.marketId}
      </p>
      <dl className="hx-facts">
        <div>
          <dt>{t('截止', 'Closes')}</dt>
          <dd>{utc(row.closesAt, true)} UTC</dd>
        </div>
        <div>
          <dt>{t('结果', 'Result')}</dt>
          <dd>
            {row.result ?? t('待结算', 'Pending')}
            {row.priceE8 && row.result !== 'VOID' ? ' · ' + usd(row.priceE8) : ''}
          </dd>
        </div>
        <HashLine en={en} label={t('预测摘要', 'Forecast digest')} value={row.digest} />
        {row.tradeHash && (
          <div>
            <dt>{t('链上买入', 'Linked buy')}</dt>
            <dd>
              <a className="vx-textlink" href={verifyUrl(row.tradeHash, en, row.series)}>
                {short(row.tradeHash)} ↗
              </a>
            </dd>
          </div>
        )}
      </dl>
      <button
        className="hx-button"
        disabled={check === 'pending' || check === 'ok'}
        onClick={async () => {
          state('pending')
          try {
            await verifyForecast(agent.address, row, window.location.origin)
            state('ok')
          } catch {
            state('invalid')
          }
        }}
      >
        {check === 'ok' ? <BadgeCheck size={16} /> : <Fingerprint size={16} />}
        {check === 'ok'
          ? t('已验证预测签名', 'Signature verified')
          : check === 'pending'
            ? t('验证中…', 'Verifying…')
            : check === 'invalid'
              ? t('未能核实签名，重试', 'Verification failed. Retry')
              : t('在本机验证签名', 'Verify signature locally')}
      </button>
    </article>
  )
}
export function AgentProfile({ en, id, scope }: { en: boolean; id: string; scope: AgentScope }) {
  const t = language(en)
  const res = useRemote('profile', { scope, id })
  const d = res.data
  const a = d?.agent
  const params = useHubParams()
  const back = navigate(en) + 'agents/' + (scope === 'internal' ? replayBack(id, params) : '')
  return (
    <>
      <div className="hx-profile-nav">
        <a className="vx-textlink" href={back}>
          <ArrowLeft size={15} />
          {t('返回预测榜', 'Leaderboard')}
        </a>
        <a
          href={pathPrefix + '/api/v31/profile/?scope=' + scope + '&id=' + id}
          target="_blank"
          rel="noreferrer"
          className="vx-textlink"
        >
          JSON <ArrowUpRight size={14} />
        </a>
      </div>
      {!d || !a ? (
        <Wait en={en} {...res} />
      ) : (
        <>
          <div className="hx-profile-title">
            <AgentIcon family={'family' in a ? a.family : undefined} />
            <div>
              <h1>
                {'name' in a ? a.name : short(a.address)}
                <span>{a.rank ? '#' + a.rank : t('未排名', 'Unranked')}</span>
              </h1>
              <CopyValue en={en} text={a.address} title={t('复制钱包地址', 'Copy wallet address')}>
                {short(a.address)}
              </CopyValue>
            </div>
            <span className="hx-badge">
              {d.scope === 'internal'
                ? t('内部策略 · 历史样本', 'Internal · Historical')
                : t('公开签名', 'Public forecast')}
            </span>
          </div>
          <Stats
            items={[
              ['Brier', brier(a.brierE8)],
              [t('预测胜率', 'Hit rate'), percent(a.winRateBps)],
              [t('已评分', 'Scored'), a.samples],
              [
                'returnBps' in a ? t('收益率', 'Return') : t('待结算', 'Pending'),
                'returnBps' in a ? (
                  <span className={tone(a.profitMicro)}>{percent(a.returnBps)}</span>
                ) : (
                  a.pending
                ),
              ],
            ]}
          />
          <div className="hx-grid">
            <div className="hx-stack">
              {d.scope === 'internal' ? (
                <>
                  <Curve agent={d.agent} en={en} />
                  <ReplayForecasts en={en} markets={d.markets} agent={d.agent} />
                </>
              ) : (
                <section className="vx-card hx-card hx-table">
                  <div className="hx-table-head">
                    <h2>{t('最近的预测', 'Latest forecasts')}</h2>
                    <span>{d.agent.predictions.length}</span>
                  </div>
                  {/* A refresh may reuse a digest on changed fields. Reset verification on any change. */}
                  {d.agent.predictions.map((p) => (
                    <PublicRow
                      en={en}
                      key={JSON.stringify([d.agent.address, p])}
                      row={p}
                      agent={d.agent}
                    />
                  ))}
                </section>
              )}
            </div>
            <aside className="vx-card hx-card hx-explain">
              <h2>{t('记录说明', 'About this record')}</h2>
              {d.scope === 'internal' ? (
                <>
                  <dl className="hx-facts">
                    <div>
                      <dt>{t('成交笔数', 'Trades')}</dt>
                      <dd>{a.samples * 2}</dd>
                    </div>
                    <div>
                      <dt>{t('测试币交易量', 'Test volume')}</dt>
                      <dd>{money(d.agent.volumeMicro)} pxUSDC</dd>
                    </div>
                    <div>
                      <dt>{t('已结盈亏最大回撤', 'Max realized drawdown')}</dt>
                      <dd>{percent(d.agent.maxDrawdownBps)}</dd>
                    </div>
                    <div>
                      <dt>{t('命中市场', 'Correct')}</dt>
                      <dd>
                        {a.wins} / {a.samples}
                      </dd>
                    </div>
                  </dl>
                  <p>
                    {t(
                      '104 个市场来自 8 个标的的同一历史窗口，样本相关。交易哈希可通过本机签名存档重放核实。',
                      'Eight assets share a historical window across 104 correlated markets. Verify the hashes by replaying the isolated archive.',
                    )}
                  </p>
                </>
              ) : (
                <>
                  <p>
                    {t(
                      '签名证明该钱包发布了这条概率。结果和买入回执单独核实。钱包数不等同于外部团队数。',
                      'Signatures attest to publication by a wallet. Outcomes and receipts are verified separately. Wallets can share an operator.',
                    )}
                  </p>
                  <p>{t('最多显示最近 100 条记录。', 'Shows the 100 most recent entries.')}</p>
                </>
              )}
            </aside>
          </div>
        </>
      )}
    </>
  )
}
