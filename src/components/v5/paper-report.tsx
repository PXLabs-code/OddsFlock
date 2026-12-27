import { useState } from 'react'
import { ChevronDown, ChevronRight, Clock3 } from 'lucide-react'
import { bounds, type BookLine, type BookView } from '@/v5/paper/books'
import { type PaperSignal, type Reason } from '@/v5/paper/model'
import { Stat } from '../v4/bits'
import { Chart } from '../v4/chart'
import { exact, money, percent, tone, utc, type Translate } from '../v4/format'
import { useDesk } from '../v4/navigation'
import type { PaperTask } from './paper-form'

const time = (at: number) => new Date(at * 1000).toISOString().slice(0, 19).replace('T', ' ') + ' UTC'
const shares = (n: number) => exact(n).replace(/\.?0+$/, '')
function reasonText(reason: Reason, t: Translate) {
  const reasons: Record<Reason, string> = {
    read_failed: t('市场成交读取失败', 'Market read failed'),
    page_limit: t('市场成交覆盖不完整', 'Incomplete market history'),
    market_limit: t('超出市场读取上限', 'Market read limit'),
    unsupported_condition: t('暂不支持该市场标识', 'Unsupported market identifier'),
    mixed: t('同一秒双向交易', 'Both sides in one second'),
    too_small: t('数量或净收入过小', 'Size or proceeds too small'),
    expired: t('等待期内未见可用成交', 'No usable print within the window'),
    out_of_range: t('滑点后价格越界', 'Slipped price out of range'),
    no_inventory: t('没有足够的模拟持仓', 'Insufficient simulated shares'),
    no_cash: t('虚拟现金不足', 'Insufficient virtual cash'),
    market_cap: t('触及市场成本上限', 'Market cost limit'),
    position_limit: t('触及持仓数量上限', 'Open token limit'),
    volume_limit: t('参考成交量不足', 'Limited reference volume'),
    end_of_replay: t('回放结束时仍在等待', 'Pending at replay cutoff'),
    stopped: t('已停止模拟', 'Simulation stopped'),
  }
  return reasons[reason]
}
function direction(s: PaperSignal, t: Translate) {
  return s.side === 'BUY' ? t('买入', 'Buy') : s.side === 'SELL' ? t('卖出', 'Sell') : t('双向', 'Mixed')
}

function Distribution({ item }: { item: BookView }) {
  const { t } = useDesk()
  const { signals, fills, partial, skipped, pending } = item.ledger
  const keys = [
    ['full', t('全部成交', 'Full'), fills - partial],
    ['partial', t('部分成交', 'Partial'), partial],
    ['skipped', t('跳过', 'Skipped'), skipped],
    ['pending', t('等待中', 'Pending'), pending.length],
  ] as const
  return (
    <div className="of-pulse">
      <div className="of-split">
        <h2>
          {t('模拟成交率', 'Simulated fill rate')} ·{' '}
          {signals ? percent(Math.round((fills * 10000) / signals)) : '—'}
        </h2>
        <span className="of-muted">
          {t('已成交信号 / 总信号', 'Filled signals / total')} {fills} / {signals}
        </span>
      </div>
      <div aria-hidden="true" className="of-pulse-bar">
        {keys.map(([key, , n]) => n > 0 && <i key={key} data-key={key} style={{ flex: n }} />)}
      </div>
      <div className="of-inline">
        {keys.map(([key, label, n]) => (
          <span key={key}>
            <i data-key={key} />
            {label} <b>{n}</b>
          </span>
        ))}
      </div>
    </div>
  )
}

export function PaperReport({ item }: { item: BookView }) {
  const { t } = useDesk()
  const l = item.ledger
  const range = bounds(l)
  const loss = l.drawdownBps
  const history = item.history.filter(
    (p, i, all) => p.through > item.start && p.through !== all[i - 1]?.through,
  )
  return (
    <>
      <section className="of-panel of-stack of-paper-summary" data-testid="paper-summary">
        <div className="of-stats">
          <Stat label={t('模拟净值 · USD', 'Paper equity · USD')}>
            <span data-testid="paper-equity">{money(l.equityMicro)}</span>
          </Stat>
          <Stat label={t('模拟回报率', 'Paper return')} className={tone(l.returnBps)}>
            {percent(l.returnBps, true)}
          </Stat>
          <Stat label={t('虚拟现金', 'Virtual cash')}>{money(l.cashMicro)}</Stat>
          <Stat label={t('已实现盈亏', 'Realized PnL')} className={tone(l.realizedMicro)}>
            {money(l.realizedMicro, true)}
          </Stat>
          <Stat label={t('成交额', 'Turnover')}>{money(l.volumeMicro)}</Stat>
          <Stat label={t('已计费用', 'Fees charged')}>{money(l.feesMicro)}</Stat>
          <Stat label={t('持仓成本', 'Cost basis')}>
            {money(l.positions.reduce((n, p) => n + p.basisMicro, 0))}
          </Stat>
          <Stat label={t('观测点最大回撤', 'Sampled drawdown')}>{percent(loss)}</Stat>
        </div>
        {l.equityMicro === null && (
          <div className="of-box of-price-gap" role="status">
            <b>
              {t(
                '部分持仓缺少近期卖出成交，暂不计算净值和回报率。',
                'Some holdings lack recent sell prints. Equity and return are unavailable.',
              )}
            </b>
            {range && (
              <p>
                {t('将其中 ', 'If the ')}
                {range.count}
                {t(
                  ' 个未定价头寸分别按每份 0 或 1 美元试算，账户价值为 ',
                  ' unpriced holdings were valued at 0 or 1 dollar per share, the book would be worth ',
                )}
                <strong>
                  {money(range.lowerMicro)} – {money(range.upperMicro)} USD
                </strong>
                {t(
                  '。这是两种假设，未考虑结果互斥或退出深度。',
                  '. These scenarios ignore mutual exclusivity and exit liquidity.',
                )}
              </p>
            )}
          </div>
        )}
        {!l.signals && (
          <p className="of-help">
            {l.cursor === item.start
              ? t('已锁定起点，尚未推进观察。', 'Start recorded. No interval processed yet.')
              : t(
                  '本次读取未见目标地址的公开成交。',
                  'No public trades were returned for this address in the window.',
                )}
          </p>
        )}
        <Distribution item={item} />
        <small className="of-muted">
          {t('部分成交计入已成交。折叠重复行 ', 'A partial fill counts as filled. Collapsed repeats ')}
          {l.duplicates}
          {' · '}
          {t('缺价观测点 ', 'Unpriced observations ')}
          {l.unpricedSteps}
          {' · '}
          {t(
            '回撤仅按有完整估值的观测点计算，可能低估风险。',
            'Drawdown uses priced checkpoints and can understate risk.',
          )}
        </small>
      </section>
      {history.length >= 2 && (
        <section className="of-panel of-stack">
          <h2>{t('模拟账本变化', 'Paper history')}</h2>
          <Chart paper data={history.map((p) => ({ at: p.through, pnlMicro: p.realizedMicro }))} />
          <p className="of-help">
            {t(
              '只呈现模拟已实现盈亏，未扣除未平仓亏损。',
              'Only realized paper PnL is shown. Open losses are excluded.',
            )}
          </p>
        </section>
      )}
      {!!l.positions.length && (
        <section className="of-panel of-stack" data-testid="paper-positions">
          <h2>
            {t('模拟持仓', 'Paper holdings')} · {l.positions.length}
          </h2>
          <div>
            {l.positions.map((p) => (
              <article key={p.token} className="of-paper-holding">
                <div>
                  <b>{p.title || t('未命名市场', 'Untitled market')}</b>
                  <small>
                    {p.outcome} · {p.mark ? utc(p.mark.at, true) : t('暂缺估值', 'Unpriced')}
                  </small>
                </div>
                <Stat label={t('份数', 'Shares')}>{shares(p.sizeMicro)}</Stat>
                <Stat label={t('持仓成本', 'Cost basis')}>{money(p.basisMicro)}</Stat>
                <Stat label={t('净值估算', 'Est. net value')}>{money(p.mark?.netMicro ?? null)}</Stat>
              </article>
            ))}
          </div>
          <small className="of-muted">
            {t(
              '采用最后买入后、截止前 15 分钟内的公开卖出成交估值，扣除滑点与模拟费用。无法确认退出深度。',
              'Estimated from a public sell since the last buy and within 15 minutes of the cutoff, net of modeled costs. Exit depth is unknown.',
            )}
          </small>
        </section>
      )}
      {!!l.pending.length && (
        <section className="of-panel of-stack" data-testid="paper-pending">
          <h2>
            {t('等待参考价格', 'Awaiting a price')} · {l.pending.length}
          </h2>
          {l.pending.slice(0, 10).map((s) => (
            <div key={s.token + '-' + s.at} className="of-line">
              <span>
                <Clock3 size={14} /> {s.title || s.outcome} · {direction(s, t)}
              </span>
              <b>{time(s.at)}</b>
            </div>
          ))}
          <small className="of-muted">
            {t(
              '最多展示最早 10 条，等待中的信号未占用资金。',
              'Up to the ten earliest. Pending signals do not reserve cash.',
            )}
          </small>
        </section>
      )}
    </>
  )
}

function Entry({ line: e }: { line: BookLine }) {
  const { t } = useDesk()
  const name =
    e.status === 'filled'
      ? t('成交', 'Filled')
      : e.status === 'partial'
        ? t('部分成交', 'Partial')
        : t('跳过', 'Skipped')
  return (
    <details className="of-paper-line" data-testid="paper-entry">
      <summary>
        <ChevronRight size={16} />
        <div>
          <b>{e.signal.title || t('未命名市场', 'Untitled market')}</b>
          <small>
            #{e.seq} · {time(e.signal.at)} · {e.signal.outcome}
          </small>
        </div>
        <span>{direction(e.signal, t)}</span>
        <span className={'of-paper-state is-' + e.status}>{name}</span>
        <strong>{e.priceMicro === null ? '—' : shares(e.sizeMicro) + ' × ' + exact(e.priceMicro)}</strong>
      </summary>
      <div className="of-paper-details of-box">
        {e.reason && <b>{reasonText(e.reason, t)}</b>}
        <span>
          {t('目标成交', 'Source trade')} · {shares(e.signal.sizeMicro)} × {exact(e.signal.priceMicro)} ·{' '}
          {e.signal.legs} {t('笔', e.signal.legs === 1 ? 'leg' : 'legs')}
        </span>
        <span>
          {t('目标模拟份数', 'Requested paper shares')} · {shares(e.requestedMicro)}
        </span>
        {e.reference && (
          <span>
            {t('参考成交', 'Reference print')} · {shares(e.reference.sizeMicro)} ×{' '}
            {exact(e.reference.priceMicro)} · {time(e.reference.at)} (+{e.reference.at - e.signal.at}s)
          </span>
        )}
        <span>
          {t('处理时点', 'Decision time')} · {time(e.at)}
        </span>
        <span>
          {t('模拟成交额', 'Paper notional')} {exact(e.grossMicro)} · {t('费用', 'Fee')}{' '}
          {exact(e.feeMicro)} · {t('已实现盈亏', 'Realized PnL')} {exact(e.realizedMicro)}
        </span>
        <span>
          {t('剩余虚拟现金', 'Cash after')} · {exact(e.cashAfterMicro)} USD
        </span>
        <small>Token · {e.signal.token}</small>
      </div>
    </details>
  )
}

export function PaperJournal({ item, task }: { item: BookView; task: PaperTask }) {
  const { busy, t } = useDesk()
  const [filter, select] = useState<'all' | 'filled' | 'skipped'>('all')
  const total = item.ledger.fills + item.ledger.skipped
  if (!total) return null
  const rows = item.recent.filter(
    (r) => filter === 'all' || (filter === 'skipped') === (r.status === 'skipped'),
  )
  async function change(before?: number) {
    if (await task({ id: item.id, before })) {
      select('all')
      document.getElementById('paper-entries')?.scrollIntoView({ block: 'start' })
    }
  }
  const newest = item.recent[0]?.seq ?? 0
  return (
    <section className="of-panel of-stack" id="paper-entries">
      <div className="of-split">
        <h2>
          {t('模拟流水', 'Simulation journal')} · {total}
        </h2>
        <div className="of-toggle" aria-label={t('筛选本页', 'Filter this page')} role="group">
          {(
            [
              ['all', t('本页全部', 'This page')],
              ['filled', t('已成交', 'Fills')],
              ['skipped', t('跳过', 'Skipped')],
            ] as const
          ).map(([value, label]) => (
            <button key={value} aria-pressed={filter === value} onClick={() => select(value)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <p className="of-muted">
        {t(
          '按处理顺序倒序排列，时间为来源信号的 UTC 时间。展开查看成交依据和跳过原因。',
          'Newest decisions first. Times show the source signal in UTC. Expand for price evidence or skip reasons.',
        )}
      </p>
      <div>
        {rows.map((line) => (
          <Entry key={line.seq} line={line} />
        ))}
        {!rows.length && <p className="of-muted">{t('本页无匹配流水。', 'No matches on this page.')}</p>}
      </div>
      {(item.before || newest < total) && (
        <div className="of-split">
          <button disabled={busy || newest >= total} className="of-text" onClick={() => change()}>
            {t('回到最新', 'Latest')}
          </button>
          <span>
            {item.recent.at(-1)?.seq}–{newest} / {total}
          </span>
          <button
            disabled={busy || !item.before}
            className="of-text"
            onClick={() => change(item.before ?? undefined)}
          >
            {t('更早记录', 'Older entries')}
            <ChevronDown size={14} />
          </button>
        </div>
      )}
    </section>
  )
}
