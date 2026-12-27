import { useState } from 'react'
import { ArrowUpRight, Columns3, SlidersHorizontal } from 'lucide-react'
import type { Agent } from '@/v4/types'
import { displayName, Modal } from './bits'
import { explanation, money, percent, periodName, shortAddress, tone } from './format'
import { Link, useDesk } from './navigation'

export type Criteria = { positive: boolean; comparable: boolean; min: number; watched: boolean }
export const allRows: Criteria = { positive: false, comparable: false, min: 0, watched: false }

export function includesAgent(row: Agent, criteria: Criteria) {
  return (
    (!criteria.positive || (row.pnlMicro !== null && row.pnlMicro > 0)) &&
    (!criteria.comparable || row.roiRank !== null) &&
    (!criteria.min || (row.closed.events ?? 0) >= criteria.min) &&
    (!criteria.watched || row.watching)
  )
}

function Compare({ agents, close }: { agents: Agent[]; close: () => void }) {
  const {
    t,
    route: { period },
  } = useDesk()
  const [chosen, select] = useState(() => [agents[0].id, agents[1].id, ''])
  const selected = chosen.map((id) => agents.find((a) => a.id === id)).filter((a): a is Agent => !!a)
  const labels = ['A', 'B', 'C']
  const fields: {
    label: string
    value: (a: Agent) => string | number
    className?: (a: Agent) => string
  }[] = [
    { label: 'PnL · USD', value: (a) => money(a.pnlMicro, true), className: (a) => tone(a.pnlMicro) },
    {
      label: t('平仓 ROI 估算', 'Est. closed ROI'),
      value: (a) => percent(a.closed.roiBps, true),
      className: (a) => tone(a.closed.roiBps),
    },
    { label: t('已平仓头寸', 'Closed positions'), value: (a) => a.closed.events ?? '—' },
    {
      label: t('盈利头寸占比', 'Profitable share'),
      value: (a) => percent(a.coverage?.summary?.winRateBps ?? null),
    },
    {
      label: t('活跃日 · UTC', 'Active dates · UTC'),
      value: (a) => a.coverage?.summary?.activeDays ?? '—',
    },
    {
      label: t('最低盈亏 · USDC', 'Worst · USDC'),
      value: (a) => money(a.coverage?.summary?.worstMicro ?? null, true),
    },
    {
      label: t('官方盈利排名', 'Official rank'),
      value: (a) => (a.platformRank ? '#' + a.platformRank : '—'),
    },
    { label: t('样本范围', 'Coverage'), value: (a) => explanation(a, t) || t('已覆盖', 'Covered') },
  ]
  return (
    <Modal
      title={periodName(period, t) + ' · ' + t('同组对比', 'Side-by-side comparison')}
      description={t(
        '可选择两至三个地址。统计按头寸计，可能遗漏未实现亏损。',
        'Compare two or three addresses. Closed positions can omit open losses.',
      )}
      close={close}
    >
      <div className="of-picks">
        {chosen.map((value, index) => (
          <label key={labels[index]}>
            <b>{labels[index]}</b>
            <select
              data-testid={'pick-' + index}
              value={value}
              onChange={(e) => select(chosen.map((id, i) => (i === index ? e.target.value : id)))}
            >
              {index === 2 && <option value="">{t('添加第三个地址', 'Add third address')}</option>}
              {agents.map((a) => (
                <option key={a.id} value={a.id} disabled={a.id !== value && chosen.includes(a.id)}>
                  {displayName(a)} · {shortAddress(a.polymarketAddress)}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
      <div className="of-matrix" data-testid="comparison">
        <table>
          <thead>
            <tr>
              <th scope="col">{t('对比项', 'Measure')}</th>
              {selected.map((a, i) => (
                <th key={a.id} scope="col">
                  <Link to={{ agent: a.id }} className="of-text" title={a.name}>
                    {labels[i]} · {displayName(a)}
                    <ArrowUpRight size={14} />
                  </Link>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {fields.map((field) => (
              <tr key={field.label}>
                <th scope="row">{field.label}</th>
                {selected.map((a) => (
                  <td key={a.id} className={field.className?.(a)}>
                    {field.value(a)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="of-muted">
        {agents[0].reference
          ? t('公开交易者仅供参考，无法确认自动化。', 'These are public traders. Automation is unknown.')
          : t(
              '地址与自动化未核验。对比可能包含登记前业绩。',
              'Unverified listings can include prior address history.',
            )}
      </p>
    </Modal>
  )
}

export function Refine({
  agents,
  count,
  options,
  onChange,
  reference,
}: {
  agents: Agent[]
  count: number
  options: Criteria
  onChange: (options: Criteria) => void
  reference: boolean
}) {
  const { t } = useDesk()
  const [open, toggle] = useState(false)
  const [comparing, compare] = useState(false)
  const active = Object.values(options).filter(Boolean).length
  return (
    <div className="of-refine">
      <div className="of-split">
        <div className="of-inline">
          <button
            className="of-text"
            data-testid="filters"
            aria-expanded={open}
            onClick={() => toggle(!open)}
          >
            <SlidersHorizontal size={15} />
            {t('筛选', 'Filters')}
            {active ? ' · ' + active : ''}
          </button>
          <span className="of-muted" role="status">
            {count}
            {t(' 条 · 保留原排名', ' results · original ranks')}
          </span>
          {active > 0 && (
            <button className="of-text" onClick={() => onChange(allRows)}>
              {t('重置', 'Reset')}
            </button>
          )}
        </div>
        {agents.length >= 2 && (
          <button className="of-text" data-testid="compare" onClick={() => compare(true)}>
            <Columns3 size={16} />
            {t('同组对比', 'Compare')}
          </button>
        )}
      </div>
      {open && (
        <div className="of-refine-controls">
          <label>
            <input
              type="checkbox"
              checked={options.positive}
              data-testid="positive"
              onChange={(e) => onChange({ ...options, positive: e.target.checked })}
            />
            {t('仅正盈利', 'Positive PnL')}
          </label>
          <label>
            <input
              type="checkbox"
              checked={options.comparable}
              data-testid="comparable"
              onChange={(e) => onChange({ ...options, comparable: e.target.checked })}
            />
            {t('可计算平仓 ROI', 'Closed ROI available')}
          </label>
          <label>
            {t('平仓头寸数', 'Closed positions')}
            <select
              data-testid="minimum"
              value={options.min}
              onChange={(e) => onChange({ ...options, min: Number(e.target.value) })}
            >
              <option value="0">{t('不限', 'Any')}</option>
              {[5, 25, 100].map((min) => (
                <option key={min} value={min}>
                  ≥ {min}
                </option>
              ))}
            </select>
          </label>
          {!reference && (
            <label>
              <input
                type="checkbox"
                checked={options.watched}
                onChange={(e) => onChange({ ...options, watched: e.target.checked })}
              />
              {t('仅关注', 'Saved only')}
            </label>
          )}
        </div>
      )}
      {comparing && agents.length >= 2 && <Compare agents={agents} close={() => compare(false)} />}
    </div>
  )
}
