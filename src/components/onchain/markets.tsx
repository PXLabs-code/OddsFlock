'use client'
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  ChartNoAxesCombined,
  Clock3,
  FileCheck2,
  Layers3,
  Plus,
  RefreshCw,
  UsersRound,
  Scale,
  ReceiptText,
} from 'lucide-react'
import { useX } from '../exchange'
import { Button } from '../ui/button'
import { Empty } from '../common'
import { date } from '@/lib/utils'
import type { Market } from '@/web3/chain'
import {
  actionName,
  amountDue,
  count,
  Explorer,
  pct,
  px,
  question,
  rule,
  SignIn,
  State,
  topic,
  useDesk,
} from './shared'

function remaining(close: bigint, now: bigint, t: (a: string, b: string) => string) {
  const seconds = Number(close - now)
  if (seconds <= 0) return t('已截止', 'Closed')
  const minutes = Math.ceil(seconds / 60),
    h = Math.floor(minutes / 60),
    d = Math.floor(h / 24)
  return d
    ? t(d + ' 天 ' + (h % 24) + ' 小时', d + 'd ' + (h % 24) + 'h')
    : h
      ? t(h + ' 小时 ' + (minutes % 60) + ' 分', h + 'h ' + (minutes % 60) + 'm')
      : t(minutes + ' 分钟', minutes + 'm')
}
function Mark({ kind }: { kind: bigint }) {
  const Icon =
    kind === 1n ? ChartNoAxesCombined : kind === 2n ? UsersRound : kind === 3n ? Layers3 : Scale
  return (
    <span className={'chain-mark kind-' + kind}>
      <Icon size={22} strokeWidth={2} />
    </span>
  )
}
export function MarketRows({ selected }: { selected: Market }) {
  const { t } = useX()
  const { snapshot, now, pick } = useDesk()
  if (!snapshot) return null
  return (
    <div className="chain-list" aria-label={t('链上市场', 'On-chain markets')}>
      {snapshot.markets.map((m) => (
        <button
          key={m.id}
          className="chain-market"
          data-market={String(m.id)}
          onClick={() => pick(m.id)}
          aria-pressed={selected.id === m.id}
        >
          <Mark kind={m.kind} />
          <div className="chain-event">
            <div className="chain-tagline">
              <b>#{String(m.id)}</b>
              {topic(m.kind, t)}
              <span>·</span>
              <Clock3 size={13} />
              {remaining(m.closesAt, now, t)}
            </div>
            <strong>{question(m, t)}</strong>
            <span className="chain-volume">
              {px(m.volume)} PX {t('成交', 'traded')} <State market={m} />
            </span>
          </div>
          <div className="chain-chance">
            <span>{t('YES 概率', 'YES chance')}</span>
            <strong>
              {m.result
                ? m.result === 1n
                  ? 'YES'
                  : m.result === 2n
                    ? 'NO'
                    : t('作废', 'Void')
                : pct(m.yesBps)}
            </strong>
            <div aria-hidden="true">
              <i
                style={{
                  width: pct(
                    m.result === 1n ? 10000n : m.result === 2n ? 0n : m.result === 3n ? 5000n : m.yesBps,
                  ),
                }}
              />
            </div>
          </div>
        </button>
      ))}
    </div>
  )
}
export function Rules({ market: m }: { market: Market }) {
  const { t, lang } = useX()
  const { snapshot } = useDesk()
  const metric = (v: bigint) => (m.kind === 1n ? px(v) + ' PX' : count(v))
  return (
    <section className="panel chain-rules">
      <div className="row">
        <h2>
          <FileCheck2 size={18} />
          {t('结算规则', 'Resolution rules')} · #{String(m.id)}
        </h2>
        <span>{date(Number(m.closesAt) * 1000, lang, true, true)}</span>
      </div>
      <p dir="auto">{rule(m, t)}</p>
      {m.kind !== 0n ? (
        <>
          <div className="chain-progress">
            <div className="row">
              <span>{topic(m.kind, t)}</span>
              <b>
                {metric(m.progress)} / {metric(m.target)}
              </b>
            </div>
            <progress
              aria-label={t('达标进度', 'Target progress')}
              value={Number(m.progress > m.target ? m.target : m.progress)}
              max={Number(m.target)}
            />
          </div>
          <small>
            {t(
              '截止后任意地址均可触发结算，按合约计数判定。交易者可以影响指标，结果仅供练习。',
              'Anyone can settle after close. The contract uses on-chain counters, which participants can influence. Practice only.',
            )}
          </small>
        </>
      ) : (
        <>
          {snapshot && (
            <div className="chain-owner">
              {t('判定地址', 'Resolver')} <Explorer value={snapshot.owner} />
            </div>
          )}
          <small>
            {t(
              '部署者在截止后 24 小时内判定结果。超时后任何人均可触发作废，每份结算 0.50 PX。',
              'The deployer resolves within 24 hours. After that anyone can void the market at 0.50 PX per share.',
            )}
          </small>
        </>
      )}
    </section>
  )
}
export function Rounds() {
  const { t } = useX(),
    { snapshot, review, readyToSign, busy, stale, connect } = useDesk()
  if (!snapshot?.available.length) return null
  return (
    <section className="panel new-rounds">
      <h2>{t('开启公开轮次', 'Start a public round')}</h2>
      <p className="helper">
        {t(
          '任何地址都能开启已结束的轮次。初始概率 50%，合约会固定结算条件。',
          'Anyone can start the next round at 50%. Contract rules are fixed.',
        )}
      </p>
      {snapshot.available.map((kind) => (
        <button
          key={kind}
          className="round-choice"
          disabled={busy || stale}
          onClick={() => (readyToSign ? review({ type: 'openRound', kind }) : connect())}
        >
          <Mark kind={kind} />
          <span>
            {kind === 1n
              ? t('24 小时成交额达到 1,000 PX', '1,000 PX traded in 24h')
              : kind === 2n
                ? t('3 天内有 5 个买入地址', '5 buyers in 3 days')
                : t('7 天后持有 500 份 YES', '500 YES shares held after 7 days')}
          </span>
          <Plus size={17} />
        </button>
      ))}
    </section>
  )
}
export function Positions() {
  const { t, hidden } = useX()
  const { snapshot, readyToSign, session, busy, stale, now, pick, review } = useDesk()
  if (!session)
    return (
      <Empty title={t('钱包登录后查看链上持仓', 'Sign in to view your positions')}>
        <SignIn />
      </Empty>
    )
  const list = snapshot?.markets.filter((m) => m.position && (m.position.yes || m.position.no))
  if (!list?.length) return <Empty title={t('本页市场暂无持仓', 'No positions in these markets')} />
  return (
    <div className="chain-positions">
      {list.map((m) => {
        const p = m.position!
        const active = !p.claimed && m.closesAt > now && !m.result && !m.paused
        return (
          <div className="chain-position" key={m.id}>
            <div className="row">
              <button onClick={() => pick(m.id)}>
                #{String(m.id)} · {question(m, t)}
                <ArrowUpRight size={15} />
              </button>
              <State market={m} />
            </div>
            <div className="chain-lots">
              {[true, false].map((yes) => {
                const n = yes ? p.yes : p.no
                return n > 0n ? (
                  <span key={String(yes)} className={yes ? 'up' : 'down'}>
                    {yes ? 'YES' : 'NO'} · {hidden ? '•••' : count(n)} {t('份', 'shares')}
                    {active && <button onClick={() => pick(m.id, yes, true)}>{t('卖出', 'Sell')}</button>}
                  </span>
                ) : null
              })}
              {p.claimed ? (
                <span>
                  {t('已领取', 'Claimed')} {hidden ? '•••' : px(p.payout)} PX
                </span>
              ) : m.result !== 0n ? (
                <Button
                  size="sm"
                  disabled={busy || stale || !readyToSign}
                  onClick={() => review({ type: 'claim', market: m.id })}
                >
                  {t('领取', 'Claim')} {hidden ? '•••' : px(amountDue(m))} PX
                </Button>
              ) : null}
            </div>
          </div>
        )
      })}
    </div>
  )
}
export function LocalHistory() {
  const { t, lang, hidden } = useX()
  const { history, recheck, checking, session, busy } = useDesk()
  if (!session)
    return (
      <Empty title={t('登录查看此钱包的交易记录', 'Sign in to see wallet activity')}>
        <SignIn />
      </Empty>
    )
  return (
    <>
      <p className="chain-history-hint">
        <ReceiptText size={17} />
        {t(
          '此设备提交的最近 60 笔交易，按钱包和网络区分。请在区块浏览器核对完整记录。',
          'Up to 60 local submissions for this wallet and network. Check the explorer for full history.',
        )}
      </p>
      {!history.length ? (
        <Empty title={t('本机还没有提交记录', 'No local submissions yet')} />
      ) : (
        history.map((r) => (
          <div className="chain-receipt" key={r.hash}>
            <div>
              <b>
                {actionName(r.type, t)}
                {r.market ? ' · #' + r.market : ''}
              </b>
              {r.status === 'confirmed' && r.amount !== undefined && (
                <small className="chain-fill">
                  {hidden ? (
                    '••••'
                  ) : (
                    <>
                      {r.shares && count(BigInt(r.shares)) + ' ' + (r.yes ? 'YES' : 'NO') + ' · '}
                      {r.type === 'buy' ? '−' : '+'}
                      {px(BigInt(r.amount))} PX
                    </>
                  )}
                </small>
              )}
              <small>
                {date(r.created, lang, true)} {r.block ? ' · ' + t('区块 ', 'Block ') + r.block : ''}
              </small>
            </div>
            <Explorer tx value={r.hash} />
            {r.deployed && <Explorer value={r.deployed} />}
            {r.status === 'pending' ? (
              <button className="chain-link" disabled={!!checking || busy} onClick={() => recheck(r)}>
                <RefreshCw size={14} className={checking === r.hash ? 'animate-spin' : ''} />
                {t('查询回执', 'Check receipt')}
              </button>
            ) : (
              <span className={r.status === 'failed' ? 'down' : 'up'}>
                {r.status === 'failed' ? t('已回滚', 'Reverted') : t('已确认', 'Confirmed')}
              </span>
            )}
          </div>
        ))
      )}
    </>
  )
}
export function Pagination({
  page,
  setPage,
  max,
}: {
  page: number
  setPage: (n: number) => void
  max: number
}) {
  const { t } = useX()
  return max > 1 ? (
    <div className="row chain-paging">
      <button disabled={page === 0} onClick={() => setPage(page - 1)}>
        <ArrowLeft size={14} />
        {t('较新', 'Newer')}
      </button>
      <span>
        {page + 1} / {max}
      </span>
      <button disabled={page >= max - 1} onClick={() => setPage(page + 1)}>
        {t('较早', 'Older')}
        <ArrowRight size={14} />
      </button>
    </div>
  ) : null
}
