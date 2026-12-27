import { useEffect, useState } from 'react'
import { BookOpen, Download } from 'lucide-react'
import type { Agent } from '@/v4/types'
import type { Trail } from '@/v4/evidence/model'
import { localJson } from '@/v4/client'
import { reviewState, type Reputation } from '@/v5/reputation/model'
import { versionWindows } from '@/v5/reputation/periods'
import { useDesk } from '../v4/navigation'
import { periodName, utc } from '../v4/format'
import { downloadJson } from '../v4/export'
import { categoryLabel, methodLabel, PublishButton } from './statements'
import { Questions } from './questions'

type Props = { agent: Agent; trail: Trail | null | undefined }
function RecordView({ agent, trail, history }: Props & { history: Reputation }) {
  const {
    data: { period, viewer },
    t,
  } = useDesk()
  const [selected, select] = useState<number>()
  const { releases, reviews } = history
  const row = releases.find((x) => x.version === selected) ?? releases[0]
  const spans = versionWindows(history, trail?.samples ?? [])
  const periodData = spans.find((w) => w.version === row.version)!
  const outstanding = reviews.filter((x) => reviewState(x.events).outstanding)
  const items = reviews.filter((r) => r.version === row.version)
  const owner = agent.creatorId === viewer.id
  function save() {
    // Never export the viewer-relative flag or preference fields.
    downloadJson('oddsflock-declarations-' + agent.id, {
      schema: 'oddsflock.declarations.v1',
      asOf: history.asOf,
      verified: false,
      agentId: agent.id,
      address: agent.polymarketAddress,
      createdAt: agent.createdAt,
      archivedAt: history.archivedAt,
      declarations: releases,
      questions: reviews.map(({ id, version, topic, events }) => ({ id, version, topic, events })),
      observations: trail ? { period, windows: spans } : null,
    })
  }
  return (
    <>
      <div className="of-split">
        <label className="of-field of-release-picker">
          <span>{t('选择声明版本', 'Declaration version')}</span>
          <select
            data-testid="select-release"
            value={row.version}
            onChange={(e) => select(Number(e.target.value))}
          >
            {releases.map((r) => {
              const pending = outstanding.filter((q) => q.version === r.version).length
              return (
                <option key={r.version} value={r.version}>
                  v{r.version} · {utc(r.publishedAt, true)}
                  {pending ? ' · ' + t('待核', 'Pending') + ' ' + pending : ''}
                </option>
              )
            })}
          </select>
        </label>
        <PublishButton agent={agent} />
      </div>
      <div data-testid="version-record" className="of-box of-version-summary">
        <div className="of-split">
          <b>
            v{row.version} · {categoryLabel(row.category, t)}
          </b>
          <small>
            {t('自述', 'Declared')} · {methodLabel(row.method, t)}
          </small>
        </div>
        <p>{row.description}</p>
        <p className="of-help">
          {row.changes
            ? t('变更说明 · ', 'Changes · ') + row.changes
            : t('首次登记', 'Original registration')}
        </p>
        <div className="of-version-evidence">
          <span>
            {t('观察区间', 'Observation interval')} · {utc(periodData.start, true)} →{' '}
            {periodData.end === null ? t('至今', 'Present') : utc(periodData.end, true)}
          </span>
          {trail === undefined ? (
            <span role="status">{t('读取观察记录…', 'Reading observations…')}</span>
          ) : trail === null ? (
            <span>{t('本机观察记录暂不可用。', 'Observation history is unavailable.')}</span>
          ) : (
            <span data-testid="version-window">
              {periodName(period, t)} · {t('完整窗口', 'Whole windows')} {periodData.windows} ·{' '}
              {t('覆盖 UTC 日', 'UTC days')} {periodData.days} · {t('有 PnL', 'With PnL')}{' '}
              {periodData.pnl} · {t('可复算平仓 ROI', 'With closed ROI')} {periodData.roi}
            </span>
          )}
        </div>
        <small className="of-muted">
          {t(
            '仅计最近 48 条中，统计周期完整落在版本生效后至下次变更或归档当秒的记录。窗口可重叠，不能据此计算策略总收益。',
            'Only the latest 48 observations whose full period falls after publication and through the next release or archive qualify. Overlapping windows cannot establish a strategy return.',
          )}
        </small>
      </div>
      <Questions key={row.version} agentId={agent.id} owner={owner} version={row.version} items={items} />
      <div className="of-split">
        <small className="of-muted" data-testid="question-total">
          {t('全部版本待核问题', 'Outstanding across all versions')} · {outstanding.length}
        </small>
        <button className="of-text" onClick={save} data-testid="export-declarations">
          <Download size={16} />
          {t('导出版本记录', 'Export declarations')}
        </button>
      </div>
    </>
  )
}

export function ReputationPanel({ agent, trail }: Props) {
  const {
    t,
    data: { viewer },
    refresh,
  } = useDesk()
  const [record, set] = useState<{ key: string; result?: Reputation }>()
  const [attempt, retry] = useState(0)
  const version = agent.disclosure?.version
  const events = agent.disclosure?.events
  const key = [viewer.id, agent.id, version, events, agent.archivedAt, refresh, attempt].join('/')
  useEffect(() => {
    const ctrl = new AbortController()
    const query = new URLSearchParams({ viewer: viewer.id, reputation: agent.id })
    localJson(query, undefined, ctrl.signal)
      .then(({ reputation: r }: { reputation: Reputation }) => {
        if (
          r?.schema !== 'oddsflock.reputation.v1' ||
          r.agentId !== agent.id ||
          !r.releases.length ||
          r.releases[0].version !== version ||
          r.archivedAt !== agent.archivedAt ||
          r.reviews.reduce((n, q) => n + q.events.length, 0) !== events
        )
          throw Error('READ_FAILED')
        if (!ctrl.signal.aborted) set({ key, result: r })
      })
      .catch(() => {
        if (!ctrl.signal.aborted) set({ key })
      })
    return () => ctrl.abort()
  }, [key, viewer.id, agent.id, agent.archivedAt, version, events])
  return (
    <section data-testid="reputation" className="of-panel of-stack">
      <div className="of-split">
        <h2 className="of-inline">
          <BookOpen size={19} />
          {t('策略版本与申诉', 'Versions and appeals')}
        </h2>
        <small className="of-muted">{t('归属与执行均未核验', 'Control and operation unverified')}</small>
      </div>
      {record?.key !== key ? (
        <span role="status">{t('读取本机档案…', 'Reading local records…')}</span>
      ) : record.result ? (
        <RecordView agent={agent} history={record.result} trail={trail} />
      ) : (
        <div className="of-split">
          <p className="of-muted">
            {t(
              '记录有变或暂不可用，请刷新页面核对。',
              'Records changed or could not be loaded. Refresh the page to check.',
            )}
          </p>
          <button className="of-text" onClick={() => retry((x) => x + 1)}>
            {t('重试', 'Retry')}
          </button>
        </div>
      )}
    </section>
  )
}
