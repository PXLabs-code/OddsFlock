'use client'
import { useEffect, useState } from 'react'
import { AlertCircle, Box, ChevronLeft, Clock3, Download, RefreshCw, ShieldCheck } from 'lucide-react'
import type { FastReport } from '@/v32/model'
import { language, navigate } from '../agents/common'
import { duration, Stamp, Flag } from './parts'
import { useLab, useArchive } from './read'
import { Rounds } from './rounds'
import { Account, Replay } from './account'
import { Receipts } from './receipts'

function Summary({ en, fast }: { en: boolean; fast: FastReport }) {
  const t = language(en)
  const { receipts } = fast
  const settled = receipts.filter((r) => r.kind === 'settle').length
  const rolls = receipts.filter((r) => r.kind === 'roll').length
  const buys = receipts.filter((r) => r.kind === 'buy').length
  const sells = receipts.filter((r) => r.kind === 'sell').length
  const progress = Math.round((settled * 100) / 3)
  const label = t('已结算市场', 'Markets settled')
  return (
    <section aria-label={t('测试网进度', 'Testnet progress')} className="vx-card lab-kpis">
      <div>
        <div
          role="progressbar"
          className="lab-ring"
          aria-valuemin={0}
          aria-valuemax={30}
          aria-valuenow={settled * 10}
          aria-label={label}
        >
          <svg aria-hidden="true" viewBox="0 0 60 60" fill="none" strokeWidth="5">
            <circle cx="30" cy="30" r="26" stroke="var(--soft)" />
            <circle
              cx="30"
              cy="30"
              r="26"
              stroke={settled ? 'var(--blue)' : 'none'}
              strokeLinecap="round"
              pathLength="3"
              strokeDasharray={settled + ' 3'}
              transform="rotate(-90 30 30)"
            />
          </svg>
          <span>{progress}%</span>
        </div>
        <div>
          <span>{label}</span>
          <strong>
            {settled * 10}
            <small> / 30</small>
          </strong>
        </div>
      </div>
      <div>
        <span>{t('自动结算', 'Settlements')}</span>
        <strong>
          {settled}
          <small> / 3 {t('轮', 'rounds')}</small>
        </strong>
      </div>
      <div>
        <span>{t('自动续期', 'Rollovers')}</span>
        <strong>
          {rolls}
          <small> / 2</small>
        </strong>
      </div>
      <div>
        <span>{t('买卖交易', 'Trades')}</span>
        <strong>
          {buys + sells}
          <small>
            {' '}
            {t('买 ', 'Buy ')}
            {buys} · {t('卖 ', 'Sell ')}
            {sells}
          </small>
        </strong>
      </div>
    </section>
  )
}

function NextWindow({ en, fast }: { en: boolean; fast: FastReport }) {
  const t = language(en)
  const [clock, tick] = useState(() => Math.floor(Date.now() / 1000))
  useEffect(() => {
    const id = setInterval(() => tick(Math.floor(Date.now() / 1000)), 1000)
    return () => clearInterval(id)
  }, [])
  const target = fast.rounds.find((row) => !row.settledAt)
  const upcoming = fast.rounds.find((row) => !row.openedAt)
  const cutoff = target && target.closesAt > clock
  const next = target && (cutoff ? target.closesAt : target.eligibleAt)
  const remaining = next && next - clock
  return (
    <div className="lab-next">
      <div>
        <Clock3 size={16} />
        {!target ? (
          t('正在等待最终对账', 'Awaiting final reconciliation')
        ) : !target.openedAt ? (
          t('等待开市记录', 'Awaiting opening receipt')
        ) : remaining && remaining > 0 ? (
          <>
            {cutoff ? t('距离截止', 'Cutoff in') : t('距离最早核价', 'Earliest check in')}{' '}
            <b>{duration(remaining)}</b>
          </>
        ) : (
          t('等待结算回执', 'Awaiting settlement receipt')
        )}
      </div>
      {upcoming && (
        <span>
          {upcoming.round === 1 ? t('首轮截止', 'First cutoff') : t('下一轮截止', 'Next round cutoff')}{' '}
          <b>
            <Stamp sec={upcoming.closesAt} date />
          </b>{' '}
          UTC
        </span>
      )}
      <span>{t('约每 5 秒刷新，时间仅供参考。', 'Checks every 5s. Times are estimates.')}</span>
    </div>
  )
}

export function LabConsole({ en }: { en: boolean }) {
  const t = language(en)
  const { data, error, busy, seconds, disabled, read } = useLab()
  const fast = data?.fast
  const archive = useArchive(data)
  return (
    <>
      <div className="lab-nav">
        <a href={navigate(en) + 'status/'}>
          <ChevronLeft size={15} />
          {t('结算与服务状态', 'Settlement monitor')}
        </a>
        <span>
          <ShieldCheck size={15} /> Base Vibenet · {t('测试网', 'Testnet')}
        </span>
      </div>
      <header className="lab-header">
        <div>
          <div className="lab-title">
            <h1>{t('5 分钟测试控制台', '5-minute test console')}</h1>
            {fast && <Flag en={en} status={fast.status} />}
          </div>
          <p>
            {fast?.status === 'passed' &&
              new Date(fast.updatedAt * 1000).toISOString().slice(0, 10) + t(' 归档 · ', ' archive · ')}
            {t(
              '每轮 10 个市场，间隔 5 分钟。测试单位不可转让，无现金价值。',
              '10 markets per round, 5 minutes apart. Test units have no cash value.',
            )}
          </p>
        </div>
        <div className="lab-actions">
          <button
            type="button"
            disabled={disabled || archive.busy}
            className="ax-secondary"
            onClick={read}
          >
            <RefreshCw size={15} className={busy ? 'ax-spin' : undefined} />
            {error ? t('重试', 'Retry') : t('刷新', 'Refresh')}
            {seconds > 0 ? ' · ' + seconds + 's' : ''}
          </button>
          <button
            type="button"
            className="ax-primary"
            disabled={disabled || error || fast?.status !== 'passed' || archive.disabled}
            onClick={archive.read}
          >
            {archive.busy ? <RefreshCw size={16} className="ax-spin" /> : <Download size={16} />}
            {t('下载报告', 'Download report')}
            {archive.seconds > 0 ? ' · ' + archive.seconds + 's' : ''}
          </button>
        </div>
      </header>
      {archive.error && !error && fast?.status === 'passed' && (
        <div className="lab-error" role="alert">
          <AlertCircle size={17} />
          {t(
            '无法核对归档与当前记录。请刷新后重试。',
            'Could not match the archive to this run. Refresh and try again.',
          )}
        </div>
      )}
      {error && (
        <div className="lab-error" role="alert">
          <AlertCircle size={17} />
          {data
            ? t(
                '刷新失败，当前显示上次成功读取的数据。',
                'Refresh failed. Showing the last successful read.',
              )
            : t('无法核验测试记录。请稍后重试。', 'Test data could not be verified. Try again later.')}
        </div>
      )}
      {!error && !data && (
        <div className="vx-card lab-empty" role="status">
          <RefreshCw size={18} className="ax-spin" />
          {t('正在读取测试记录…', 'Loading test records…')}
        </div>
      )}
      {data && !fast && (
        <div className="vx-card lab-empty" role="status">
          <Box size={18} />
          {t('暂无测试网记录', 'No testnet results yet')}
        </div>
      )}
      {fast && <Summary fast={fast} en={en} />}
      {fast?.status === 'running' && <NextWindow fast={fast} en={en} />}
      {fast?.status === 'stopped' && (
        <div className="lab-error" role="status">
          <AlertCircle size={17} />
          {t(
            '本轮测试已停止，仅显示已取得的记录。',
            'Run stopped. Only the available records are shown.',
          )}
        </div>
      )}
      {data && (
        <div className={'lab-main' + (!fast ? ' lab-no-fast' : '')} key={fast?.market}>
          {fast && <Rounds fast={fast} en={en} />}
          <aside className="lab-stack">
            {fast && <Account fast={fast} en={en} />}
            {data.local ? (
              <Replay stats={data.local} en={en} />
            ) : (
              <div className="vx-card lab-empty">
                {t('暂无独立本地压力测试记录', 'No independent local load test yet')}
              </div>
            )}
          </aside>
          {fast && <Receipts fast={fast} en={en} />}
        </div>
      )}
      {fast && (
        <p className="lab-end">
          {t('最近记录', 'Last record')} · <Stamp sec={fast.updatedAt} date /> UTC
        </p>
      )}
    </>
  )
}
