'use client'
import { useMemo, useState } from 'react'
import { ChartNoAxesColumn, Clock3, ChevronRight } from 'lucide-react'
import { DAY, quote, status, type Market, type Side } from '@domain/model'
import { useX } from './exchange'
import { Save, StateBadge, Thumb, Modal, Headline } from './common'
import { change, cn, date, marketPath, volume } from '@/lib/utils'
import Link from 'next/link'
import { Ticket } from './ticket'

export function Spark({ m, option = 0 }: { m: Market; option?: number }) {
  const { now } = useX()
  const end = m.anchor + Math.floor((now - m.anchor) / 60000) * 60000
  const { path, y } = useMemo(() => {
    const pts = Array.from({ length: 61 }, (_, i) => quote(m, option, end - ((60 - i) * DAY) / 60))
    const lo = Math.min(...pts),
      hi = Math.max(...pts)
    const values = pts.map((v) => (lo === hi ? 21 : 38 - ((v - lo) * 33) / (hi - lo)))
    return {
      path: values
        .map((v, i) => (i === 0 ? 'M' : 'L') + (2 + i * 2.3).toFixed(1) + ' ' + v.toFixed(2))
        .join(' '),
      y: values.at(-1),
    }
  }, [m, option, end])
  const color = change(m, end, option) >= 0 ? '#09ad79' : '#f05b66'
  const id = 'spark-' + m.id
  return (
    <svg className="spark" viewBox="0 0 146 46" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop stopColor={color} stopOpacity=".16" />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={path + ' L140 46H2Z'} fill={'url(#' + id + ')'} />
      <path
        d={path}
        fill="none"
        stroke={color}
        strokeWidth="1.9"
        vectorEffect="non-scaling-stroke"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="140" cy={y} r="3" fill={color} />
    </svg>
  )
}
export function Delta({ v, span = '24h' }: { v: number; span?: string }) {
  const { t } = useX()
  const value = (v > 0 ? '+' : '') + v
  const description = span + ' · ' + value + t(' 个百分点', ' percentage points')
  return (
    <span
      className={cn('delta', v > 0 ? 'up' : v < 0 ? 'down' : 'muted')}
      title={description}
      aria-label={description}
      role="img"
    >
      {v !== 0 && (
        <svg viewBox="0 0 10 8" width={9} height={8}>
          <path d={v > 0 ? 'M0 8 5 0 10 8Z' : 'M0 0 5 8 10 0Z'} fill="currentColor" />
        </svg>
      )}
      {Math.abs(v)}%
    </span>
  )
}
export function MarketCard({ m }: { m: Market }) {
  const { t, label, lang, now, data } = useX()
  const [quick, setQuick] = useState<{ option: number; side: Side } | null>(null)
  const s = status(m, now),
    multi = m.outcomes.length > 1
  const price = quote(m, 0, now),
    delta = change(m, now)
  const closed = s !== 'open'
  const order = (i: number, short = false) => (
    <div className={short ? 'mini-orders' : 'orders'}>
      {(['YES', 'NO'] as Side[]).map((side) => (
        <button
          key={side}
          disabled={closed}
          className={cn('order', side === 'YES' ? 'positive' : 'negative')}
          onClick={() => setQuick({ side, option: i })}
        >
          {side}
          {!short && <span>{quote(m, i, now, side)}¢</span>}
        </button>
      ))}
    </div>
  )
  return (
    <article className={cn('market-card', multi && 'multiple')}>
      <div className="card-head">
        <Thumb m={m} />
        <Link href={marketPath(m)} className="card-title" title={label(m.title)}>
          <span>
            <Headline text={label(m.title)} />
          </span>
        </Link>
        <Save m={m} />
      </div>
      {multi ? (
        <div className="outcome-list">
          {m.outcomes.slice(0, 2).map((o, i) => (
            <div key={i} className="outcome-row">
              <Link href={marketPath(m, i)}>{label(o.name)}</Link>
              <b className="odds-circle">
                <svg viewBox="0 0 18 18" width={17} height={17} aria-hidden>
                  <circle cx="9" cy="9" r="7" stroke="var(--line)" fill="none" strokeWidth="2.6" />
                  <circle
                    cx="9"
                    cy="9"
                    r="7"
                    stroke="var(--blue)"
                    fill="none"
                    strokeWidth="2.6"
                    pathLength="100"
                    strokeDasharray={quote(m, i, now) + ' 100'}
                    transform="rotate(-90 9 9)"
                    strokeLinecap="round"
                  />
                </svg>
                {quote(m, i, now)}%
              </b>
              {order(i, true)}
            </div>
          ))}
          <Link className="others" href={marketPath(m)}>
            {t('全部 ' + m.outcomes.length + ' 个选项', 'All ' + m.outcomes.length + ' outcomes')}{' '}
            <ChevronRight size={12} />
          </Link>
        </div>
      ) : (
        <>
          <div className="probability">
            <div>
              <strong>{price}%</strong>
              <Delta v={delta} />
            </div>
            <Spark m={m} />
          </div>
          {order(0)}
        </>
      )}
      <div className="card-foot">
        <span>
          <ChartNoAxesColumn size={15} strokeWidth={2.3} />
          {lang === 'zh' ? '成交量 ' + volume(m.volume, lang) : volume(m.volume, lang) + ' Vol.'}
        </span>
        {closed ? (
          <StateBadge m={m} />
        ) : (
          <span title={date(m.ends, lang, true, true)}>
            <Clock3 size={14} />
            {date(m.ends, lang)}
            {t(' 截止', '')}
          </span>
        )}
      </div>
      {quick && (
        <Modal open close={() => setQuick(null)} title={t('快捷交易', 'Quick trade')}>
          <Link href={marketPath(m, quick.option, quick.side)} className="quick-title">
            <Thumb m={m} size={40} />
            {label(m.title)}
            <ChevronRight size={16} className="ml-auto shrink-0" />
          </Link>
          <Ticket
            key={data.me.id}
            m={m}
            initial={quick.option}
            initialSide={quick.side}
            onDone={() => setQuick(null)}
          />
        </Modal>
      )}
    </article>
  )
}
