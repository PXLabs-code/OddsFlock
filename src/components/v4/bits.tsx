import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, ChevronRight, HelpCircle, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import type { Agent } from '@/v4/types'
import { money, periodName, periods, shortAddress, sourceName, utc } from './format'
import { go, Link, useDesk } from './navigation'
import { message } from './feedback'
import { Avatar } from './art'

export function Modal({
  title,
  description,
  close,
  children,
}: {
  title: string
  description: string
  close: () => void
  children: ReactNode
}) {
  const { t, busy, feedback } = useDesk()
  const [focus] = useState(() => document.activeElement)
  const [prior] = useState(feedback)
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="of-overlay" />
        <Dialog.Content
          className="of-modal"
          onCloseAutoFocus={(e) => {
            e.preventDefault()
            if (focus instanceof HTMLElement && focus.isConnected) focus.focus()
          }}
        >
          <div className="of-split">
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Close disabled={busy} aria-label={t('关闭', 'Close')} className="of-icon">
              <X size={19} />
            </Dialog.Close>
          </div>
          <Dialog.Description className="of-muted">{description}</Dialog.Description>
          {children}
          {feedback?.error && feedback !== prior && (
            <p className="of-warning" role="alert">
              {message(feedback.error, t)}
            </p>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

export function Periods() {
  const { route, t, busy } = useDesk()
  return (
    <div className="of-period" role="group" aria-label={t('统计周期', 'Period')}>
      {periods.map((p) => (
        <button
          key={p}
          disabled={busy}
          data-testid={'period-' + p}
          aria-pressed={route.period === p}
          onClick={() => go(route, { period: p }, true)}
        >
          {periodName(p, t)}
        </button>
      ))}
    </div>
  )
}
export function Filters() {
  const { route, t } = useDesk()
  return (
    <>
      <div className="of-toggle" role="group" aria-label={t('排名指标', 'Rank by')}>
        <button
          data-testid="metric-pnl"
          aria-pressed={route.metric === 'pnl'}
          onClick={() => go(route, { metric: 'pnl' }, true)}
        >
          {t('盈利总额 PnL', 'Profit · PnL')}
        </button>
        <button
          data-testid="metric-roi"
          aria-pressed={route.metric === 'roi'}
          onClick={() => go(route, { metric: 'roi' }, true)}
        >
          {t('已平仓 ROI（估算）', 'Est. closed ROI')}
        </button>
      </div>
      <Periods />
    </>
  )
}

export function Rules() {
  const { t } = useDesk()
  const [open, setOpen] = useState(false)
  return (
    <>
      <button className="of-text" onClick={() => setOpen(true)}>
        <HelpCircle size={15} />
        {t('排名规则', 'Ranking rules')}
      </button>
      {open && (
        <Modal
          title={t('排名规则与数据来源', 'Rankings & sources')}
          description={t(
            '公开数据来自 Polymarket Data API v2。跟投意向仅在本机记录。',
            'Public data from Polymarket Data API v2. Interest is recorded locally only.',
          )}
          close={() => setOpen(false)}
        >
          <div className="of-guide">
            <p>
              <b>{t('盈利总额 PnL', 'Profit · PnL')}</b>
              {t(
                '采用所选周期官方交易者榜的美元盈亏。1D、7D、30D、全部对应官方日、周、月和全部。曲线展示累计已实现盈亏，口径与时间可能不同。',
                'USD profit from the official daily, weekly, monthly or all-time leaderboard. Cumulative realized history may use a different methodology and timestamp.',
              )}
            </p>
            <p>
              <b>{t('已平仓 ROI（估算）', 'Est. closed ROI')}</b>
              {t(
                '按最后活动时间选取最近 1、7、30 天或全部已平仓头寸。已实现盈亏合计 ÷ 估算买入成本合计。单条成本为平均买价 × 累计份数。周转可能重复统计成本，未兑现亏损可能遗漏，无法衡量账户总回报。',
                'Total realized PnL divided by estimated buy cost for positions closed with last activity in the past 1, 7 or 30 days, or all time. Cost is average price × total size. Reused capital can count more than once. Open losses may be absent. This cannot measure total account returns.',
              )}
            </p>
            <p>
              <b>{t('分榜与缺数', 'Cohorts & gaps')}</b>
              {t(
                '登记 Agent 与官方 PnL 前 10 位公开交易者分别比较。各按单一指标从高到低，并列名次为 1、1、3。未上榜、分页不全、无样本或成本不明时，该项显示“—”。另一有效指标单独排名。意向和关注不参与排名。',
                'Registered agents and up to ten official PnL leaders rank separately by one metric, before rounding. Ties share ranks (1, 1, 3). Missing data, partial pages or unknown costs leave that metric unranked. Interest and bookmarks do not affect ranks.',
              )}
            </p>
            <p>
              <b>{t('身份与风险', 'Ownership & risk')}</b>
              {t(
                '地址归属和自动化均未核验。策略可能全仓押注，单一事件可能导致全部本金损失。',
                'Ownership and automation are unverified. A single all-in bet can cause a total loss.',
              )}
            </p>
          </div>
        </Modal>
      )}
    </>
  )
}

export function Stat({
  label,
  children,
  className = '',
}: {
  label: string
  children: ReactNode
  className?: string
}) {
  return (
    <div className="of-stat">
      <span>{label}</span>
      <strong className={className}>{children}</strong>
    </div>
  )
}
export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="of-line">
      <span>{label}</span>
      <b>{children}</b>
    </div>
  )
}

export const displayName = (a: Agent) =>
  /^0x[0-9a-f]{40}/i.test(a.name) ? shortAddress(a.polymarketAddress) : a.name
export function AgentLink({ agent: a }: { agent: Agent }) {
  return (
    <Link to={{ agent: a.id }} className="of-agent" data-testid="detail-link" title={a.name}>
      <Avatar id={a.polymarketAddress} />
      <span>
        <b>{displayName(a)}</b>
        <small>{a.reference ? shortAddress(a.polymarketAddress) : a.creatorId}</small>
      </span>
    </Link>
  )
}
export function Profile({ address, full = false }: { address: string; full?: boolean }) {
  if (!/^0x[0-9a-f]{40}$/i.test(address)) return <>—</>
  return (
    <a
      className="of-text"
      href={'https://polymarket.com/profile/' + address}
      target="_blank"
      rel="noopener noreferrer"
      title={address}
    >
      {full ? 'Polymarket' : shortAddress(address)}
      <ArrowUpRight size={14} />
    </a>
  )
}
export function Source({ agent: a }: { agent: Agent }) {
  const { t } = useDesk()
  const date = a.fetchedAt ? utc(a.fetchedAt, true) : ''
  return (
    <span className={'of-status of-' + a.source} title={date}>
      {sourceName(a, t)}
    </span>
  )
}

export function History({ agents }: { agents: Agent[] }) {
  const {
    t,
    data: { period },
  } = useDesk()
  return (
    <div className="of-history">
      {agents.map((a) => (
        <div className="of-history-item" key={a.id}>
          <AgentLink agent={a} />
          <span className="of-muted">
            {a.archivedAt === null ? t('已登记', 'Listed') : t('已归档', 'Archived')}
            <br />
            {utc(a.archivedAt ?? a.createdAt, true)}
          </span>
          <Stat label={periodName(period, t) + ' PnL · USD'}>{money(a.pnlMicro, true)}</Stat>
          <Stat label={t('意向人数', 'Interest')}>{a.intentCount}</Stat>
          <Link
            className="of-icon"
            to={{ agent: a.id }}
            aria-label={a.name + ' · ' + t('详情', 'Details')}
          >
            <ChevronRight size={18} />
          </Link>
        </div>
      ))}
    </div>
  )
}
