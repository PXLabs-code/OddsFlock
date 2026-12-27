import { useEffect, useRef, useState } from 'react'
import { ArrowDownRight, ListChecks, LoaderCircle } from 'lucide-react'
import { inspectLab } from '@/v4/client'
import type { Agent, DetailData, Inspection, ReviewProgress } from '@/v4/types'
import { realizedDrawdown } from '@/v4/metrics/evidence'
import { useDesk } from './navigation'
import { Row, Stat } from './bits'
import { money, percent, tone, utc } from './format'

export function Decline({ points }: Pick<DetailData, 'points'>) {
  const { t } = useDesk()
  const loss = realizedDrawdown(points)
  if (!loss) return null
  return (
    <div className="of-box" data-testid="realized-drawdown">
      <Row label={t('累计已实现盈亏的最大回落 · USDC', 'Largest fall in realized PnL · USDC')}>
        <span className="of-inline">
          {loss.declineMicro > 0 && <ArrowDownRight size={15} aria-hidden />}
          {money(loss.declineMicro)}
        </span>
      </Row>
      <small className="of-muted">
        {loss.declineMicro > 0 && (
          <>
            {utc(loss.peakAt, true)} → {utc(loss.troughAt, true)} ·{' '}
          </>
        )}
        {loss.observations}{' '}
        {t(
          '个观测点。仅比较曲线中的先高后低，未计入浮亏，无法代表账户净值回撤。',
          'observations. Peak to later low in this series only. Open losses and equity drawdown are unknown.',
        )}
      </small>
    </div>
  )
}

export function HistoryEvidence({ agent: a }: { agent: Agent }) {
  const {
    data: { viewer, period },
    t,
  } = useDesk()
  const [state, update] = useState<'ready' | 'loading' | 'error' | Inspection>('ready')
  const [progress, show] = useState<ReviewProgress>()
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  const detail = typeof state === 'object' ? state : null
  const info = detail ? detail.coverage : a.coverage
  const pages = detail ? detail.pages : a.closedPages
  const stats = info?.summary
  const check = async () => {
    if (controller.current) return
    const ctl = new AbortController()
    controller.current = ctl
    show(undefined)
    update('loading')
    try {
      const result = await inspectLab(viewer.id, a.polymarketAddress, period, ctl.signal, (value) => {
        if (!ctl.signal.aborted) show(value)
      })
      if (!ctl.signal.aborted) update(result)
    } catch {
      if (!ctl.signal.aborted) update('error')
    } finally {
      if (controller.current === ctl) controller.current = null
    }
  }
  return (
    <section className="of-panel of-stack" data-testid="history-evidence">
      <div className="of-split">
        <h2>{t('平仓记录核查', 'Closed positions review')}</h2>
        {info && <span className="of-muted">{utc(info.asOf, true)}</span>}
      </div>
      {info ? (
        <div className="of-box">
          <Row
            label={
              info.complete
                ? t('已覆盖所选周期', 'Period covered')
                : t('仅读取部分记录', 'Partial history')
            }
          >
            {pages}
            {t(' 页 · ', ' pages · ')}
            {info.checked}
            {t(' 个头寸', ' positions')}
          </Row>
          <Row label={t('缺少均价或累计份数', 'Missing price or quantity')}>{info.missingCost}</Row>
          {detail && (
            <Row label={t('复核平仓 ROI 估算', 'Reviewed closed ROI estimate')}>
              {percent(detail.closed.roiBps, true)}
            </Row>
          )}
          {info.missingCost > 0 && (
            <span className="of-muted">
              {t(
                '缺失的买入成本会影响整组收益率。零成本记录也会保留。',
                'Missing acquisition costs prevent a return estimate. Zero-cost entries stay in the sample.',
              )}
            </span>
          )}
        </div>
      ) : (
        <p className="of-muted">{t('暂无可核查的样本。', 'No valid sample available.')}</p>
      )}
      {stats && (
        <>
          <div className="of-stats">
            <Stat label={t('盈利头寸占比', 'Profitable share')}>{percent(stats.winRateBps)}</Stat>
            <Stat label={t('活跃日 · UTC', 'Active days · UTC')}>{stats.activeDays}</Stat>
            <Stat label={t('最高盈亏 · USDC', 'Best · USDC')} className={tone(stats.bestMicro)}>
              {money(stats.bestMicro, true)}
            </Stat>
            <Stat label={t('最低盈亏 · USDC', 'Worst · USDC')} className={tone(stats.worstMicro)}>
              {money(stats.worstMicro, true)}
            </Stat>
          </div>
          <div>
            <div className="of-outcomes" aria-hidden="true">
              {[stats.profitable, stats.flat, stats.losing].map((n, i) => (
                <span key={i} style={{ flex: n }} />
              ))}
            </div>
            <p className="of-muted">
              {t('盈利 ', 'Profitable ')}
              {stats.profitable} · {t('持平 ', 'Flat ')}
              {stats.flat} · {t('亏损 ', 'Losing ')}
              {stats.losing}
            </p>
          </div>
          <p className="of-muted">
            {t(
              '按平仓头寸的末次活动归入 UTC 日期，持平头寸也计入分母。同一事件可以有多个头寸。',
              'Counts closed positions by last activity in UTC, including flat outcomes. One event can have multiple positions.',
            )}
          </p>
        </>
      )}
      {detail && (
        <p className="of-muted" role="status">
          {t('单独复核不改变榜单名次。', 'This separate review leaves the ranking unchanged.')}{' '}
          {info &&
            !info.complete &&
            t(
              '达到复核上限，未计算全期指标。',
              'Review limit reached. Full-period statistics are withheld.',
            )}
        </p>
      )}
      {!detail && !info?.complete && (
        <>
          <p className="of-muted">
            {t(
              '可按该地址单独复核最多 10,000 个头寸。遇到缺失成本时仍可核对盈亏笔数。',
              'Review up to 10,000 positions for this address. Outcomes can be counted even when costs are missing.',
            )}
          </p>
          <div className="of-split">
            <button
              type="button"
              className="of-button of-ghost"
              data-testid="inspect"
              onClick={check}
              disabled={state === 'loading'}
            >
              {state === 'loading' ? <LoaderCircle size={16} /> : <ListChecks size={16} />}
              {state === 'loading'
                ? t('正在读取…', 'Checking…')
                : state === 'error'
                  ? t('重试复核', 'Retry review')
                  : t('复核更多记录', 'Review more positions')}
            </button>
            {state === 'loading' && (
              <>
                <span className="of-muted" role="status">
                  {progress && (
                    <>
                      {progress.pages}
                      {t(' 页 · 已接收 ', ' pages · ')}
                      {progress.received}
                      {t(' 个头寸', ' positions received')}
                    </>
                  )}
                </span>
                <button
                  className="of-text"
                  type="button"
                  data-testid="stop-review"
                  onClick={() => {
                    controller.current?.abort()
                    controller.current = null
                    update('ready')
                  }}
                >
                  {t('停止复核', 'Stop review')}
                </button>
              </>
            )}
            {state === 'error' && (
              <span role="alert" className="of-muted">
                {t(
                  '复核未完成，原数据已保留。',
                  'Could not complete review. The original data is unchanged.',
                )}
              </span>
            )}
          </div>
        </>
      )}
    </section>
  )
}
