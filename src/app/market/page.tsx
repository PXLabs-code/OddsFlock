'use client'
import { useState } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { toast } from 'sonner'
import {
  ChevronRight,
  Clock3,
  ChartNoAxesColumn,
  Droplets,
  Link2,
  ChevronDown,
  BookOpenText,
  Send,
  MessagesSquare,
  ArrowDown,
  ArrowUp,
} from 'lucide-react'
import {
  DAY,
  LOT,
  MINUTE,
  quote,
  categories,
  random,
  seedFor,
  status,
  type Market,
  type Side,
} from '@domain/model'
import { useX } from '@/components/exchange'
import { Empty, Save, Thumb, StateBadge, Tabs, Avatar, Headline } from '@/components/common'
import { Ticket } from '@/components/ticket'
import { MarketCard, Delta } from '@/components/market-card'
import { Button } from '@/components/ui/button'
import { Series } from '@/components/series'
import { cn, date, number, volume, marketPath } from '@/lib/utils'
const spans: Record<string, number> = {
  '1H': 60 * MINUTE,
  '6H': 360 * MINUTE,
  '1D': DAY,
  '1W': 7 * DAY,
  '1M': 30 * DAY,
  ALL: Infinity,
}
function ProbChart({ m, option, choose }: { m: Market; option: number; choose: (n: number) => void }) {
  const { now, t, label } = useX()
  const [span, setSpan] = useState('1W')
  const num = span === '1H' ? 60 : 144
  const end = m.resolvedAt ?? Math.min(m.ends, m.pausedAt ?? now, now)
  const begin = Math.max(m.created, end - spans[span])
  const points = Array.from({ length: num + 1 }, (_, i) => {
    const time = Math.round(begin + (Math.max(1, end - begin) * i) / num)
    return { time, value: quote(m, option, time) }
  })
  const price = quote(m, option, now)
  return (
    <section className="prob-chart">
      {m.outcomes.length > 1 && (
        <div className="options noscroll">
          {m.outcomes.map((o, i) => (
            <button key={i} className={i === option ? 'active' : ''} onClick={() => choose(i)}>
              {label(o.name)} <b>{quote(m, i, now)}%</b>
            </button>
          ))}
        </div>
      )}
      <div className="chart-head">
        <div className="primary-prob">
          <strong>{price}%</strong>
          <span>{t('发生概率', 'chance')}</span>
          <Delta v={price - points[0].value} />
        </div>
        <Tabs
          pills
          items={Object.fromEntries(Object.keys(spans).map((k) => [k, k]))}
          active={span}
          onChange={setSpan}
        />
      </div>
      <Series
        points={points}
        probability
        aria={t('历史发生概率', 'Probability history') + ' ' + span + ' · ' + price + '%'}
      />
    </section>
  )
}
function Book({ m, option }: { m: Market; option: number }) {
  const { t, now } = useX(),
    [side, setSide] = useState<Side>('YES')
  const px = quote(m, option, now, side)
  const seed = seedFor(m.id + side + option) + Math.floor(now / MINUTE)
  const depth = (ask: boolean) =>
    Array.from({ length: 5 }, (_, i) => {
      const price = px + (ask ? 1 : -1) * (i + 1),
        size = Math.floor(115 + (random(seed + price) * m.liquidity) / 220)
      return { price, size }
    }).filter((r) => r.price > 0 && r.price < 100)
  if (status(m, now) !== 'open') return <Empty title={t('当前没有挂单', 'No open orders')} />
  return (
    <div className="order-book">
      <div className="row">
        <Tabs pills active={side} items={{ YES: 'YES', NO: 'NO' }} onChange={(k) => setSide(k as Side)} />
        <span className="helper">
          {t('模拟深度 · 按当前报价成交', 'Illustrative depth · Fills at quote')}
        </span>
      </div>
      <div className="depth-grid">
        {[false, true].map((ask) => {
          const rows = depth(ask)
          return (
            <div key={String(ask)}>
              <div className="depth-head">
                <span>{ask ? t('卖价', 'Ask') : t('买价', 'Bid')}</span>
                <span>{t('份额', 'Shares')}</span>
                <span>{t('总计', 'Total')}</span>
              </div>
              {rows.map((r) => (
                <div className="depth-row" key={r.price}>
                  <i
                    className={ask ? 'negative' : 'positive'}
                    style={{
                      width: Math.round((r.size / Math.max(...rows.map((o) => o.size))) * 100) + '%',
                    }}
                  />
                  <b className={ask ? 'down' : 'up'}>{r.price}¢</b>
                  <span>{number(r.size)}</span>
                  <span>{number((r.price * r.size) / 100)}</span>
                </div>
              ))}
              {!rows.length && <p className="muted p-3">—</p>}
            </div>
          )
        })}
      </div>
    </div>
  )
}
function Feed({ m, option }: { m: Market; option: number }) {
  const { data, now, t, lang } = useX()
  const end = m.resolvedAt ?? Math.min(m.ends, m.pausedAt ?? now, now)
  const historical = m.custom
    ? []
    : Array.from({ length: 10 }, (_, i) => {
        const time = Math.floor(end / MINUTE) * MINUTE - (i * 4 + 1) * MINUTE
        const n = random(seedFor(m.id) + i),
          side: Side = n > 0.45 ? 'YES' : 'NO'
        return {
          time,
          side,
          lots: LOT * Math.round(35 + random(i + 8) * 620),
          type: n > 0.2 ? 'buy' : 'sell',
          price: quote(m, option, time, side),
          id: 'mock-' + i,
        }
      }).filter((e) => e.time >= m.created)
  const rows = [...data.feed.filter((f) => f.market === m.id && f.option === option), ...historical]
    .sort((a, b) => b.time - a.time)
    .slice(0, 18)
  if (rows.length === 0) return <Empty title={t('暂无成交', 'No trades yet')} />
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>{t('方向', 'Trade')}</th>
            <th>{t('价格', 'Price')}</th>
            <th>{t('份额', 'Shares')}</th>
            <th>{t('时间', 'Time')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td>
                <span className={cn('inline-flex items-center gap-1', r.side === 'YES' ? 'up' : 'down')}>
                  {r.type === 'buy' ? <ArrowDown size={14} /> : <ArrowUp size={14} />}
                  {r.type === 'buy' ? t('买入', 'Buy') : t('卖出', 'Sell')} {r.side}
                </span>
              </td>
              <td>{r.price}¢</td>
              <td>{number(r.lots / LOT, 4)}</td>
              <td className="muted">{date(r.time, lang, true)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
function Comments({ m }: { m: Market }) {
  const { data, lang, t, execute, busy } = useX()
  const [text, setText] = useState('')
  const comments = data.comments.filter((c) => c.market === m.id)
  return (
    <div className="comments">
      <form
        onSubmit={async (e) => {
          e.preventDefault()
          if (text.trim() && (await execute({ type: 'comment', market: m.id, body: text }))) setText('')
        }}
      >
        <textarea
          className="field"
          value={text}
          placeholder={t('分享你的预测依据…', 'What informs your prediction?')}
          maxLength={500}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="row">
          <small className="muted">{text.length} / 500</small>
          <Button size="sm" type="submit" disabled={busy || !text.trim()}>
            <Send />
            {t('发布评论', 'Post')}
          </Button>
        </div>
      </form>
      {comments.map((c) => (
        <article className="notice" key={c.id}>
          <Avatar name={c.name} own={c.user === data.me.id} />
          <div>
            <b>{c.name}</b> <small>{date(c.time, lang, true)}</small>
            <p>{c.body}</p>
          </div>
        </article>
      ))}
      {!comments.length && (
        <div className="empty">
          <MessagesSquare />
          {t('还没有评论，写下你的观点吧', 'No comments yet. Start the discussion.')}
        </div>
      )}
    </div>
  )
}
function Detail({ m, initial, side, sell }: { m: Market; initial: number; side: Side; sell: boolean }) {
  const { data, lang, label, t } = useX()
  const [option, setOpt] = useState(initial),
    [tab, setTab] = useState('book')
  const choice = m.outcomes[option] ? option : 0
  const related = data.markets
    .filter((x) => x.id !== m.id && x.category === m.category)
    .sort((a, b) => b.heat - a.heat)
    .slice(0, 4)
  const count = data.comments.filter((x) => x.market === m.id).length
  async function share() {
    const link = new URL(
      (process.env.NEXT_PUBLIC_BASE_PATH || '') + marketPath(m, choice, side),
      location.origin,
    )
    try {
      await navigator.clipboard.writeText(link.href)
      toast.success(t('链接已复制', 'Link copied'))
    } catch {
      window.prompt(t('复制链接', 'Copy link'), link.href)
    }
  }
  return (
    <>
      <div className="crumbs">
        <Link href="/">
          {t('市场', 'Markets')}
        </Link>
        <ChevronRight size={14} />
        <Link href={'/?cat=' + m.category}>{label(categories[m.category])}</Link>
        <ChevronRight size={14} />
        <StateBadge m={m} />
      </div>
      <div className="split">
        <div className="panel overview">
          <div className="event-top">
            <Thumb m={m} size={62} />
            <h1>
              <Headline text={label(m.title)} />
            </h1>
            <button
              type="button"
              className="icon-btn"
              onClick={share}
              aria-label={t('复制链接', 'Copy link')}
              title={t('复制链接', 'Copy link')}
            >
              <Link2 size={19} />
            </button>
            <Save m={m} />
          </div>
          <div className="event-meta">
            <span>
              <ChartNoAxesColumn size={16} />
              {t('成交量', 'Volume')} <b>{volume(m.volume, lang)}</b>
            </span>
            <span>
              <Droplets size={15} />
              {t('流动性', 'Liquidity')} <b>{volume(m.liquidity, lang)}</b>
            </span>
            <span>
              <Clock3 size={15} />
              {date(m.ends, lang, true, true)} {t('截止', 'close')}
            </span>
          </div>
          <ProbChart m={m} option={choice} choose={setOpt} />
        </div>
        <aside className="panel ticket-frame">
          <Ticket
            key={data.me.id}
            m={m}
            selection={choice}
            onOption={setOpt}
            initialSide={side}
            startSell={sell}
          />
        </aside>
        <div className="below-chart">
          <details className="panel rules" open>
            <summary>
              <BookOpenText size={17} />
              {t('市场结算规则', 'Resolution rules')}
              <ChevronDown size={17} />
            </summary>
            <div className="prose">
              <p>{label(m.rules)}</p>
              <p className="helper">
                {(m.outcomes.length === 1
                  ? t(
                      '满足条件则 YES 获胜，否则 NO 获胜。',
                      'YES wins if the condition holds, otherwise NO wins.',
                    )
                  : t(
                      '仅一个选项可获胜，其他选项的 NO 同时获胜。',
                      'One option wins. NO pays on all other options.',
                    )) +
                  ' ' +
                  t(
                    '以管理员公布的模拟结果为准，每份正确合约结算 1 积分。',
                    'An administrator resolves this simulation. Each correct share pays one credit.',
                  )}
              </p>
            </div>
          </details>
          <section className="panel activity">
            <Tabs
              items={{
                book: t('订单簿', 'Order book'),
                trades: t('最新成交', 'Trades'),
                comments: t('评论', 'Comments') + ' (' + count + ')',
              }}
              active={tab}
              onChange={setTab}
            />
            {tab === 'book' ? (
              <Book m={m} option={choice} />
            ) : tab === 'comments' ? (
              <Comments m={m} />
            ) : (
              <Feed m={m} option={choice} />
            )}
          </section>
        </div>
      </div>
      {!!related.length && (
        <section className="related">
          <h2>{t('相关市场', 'Related markets')}</h2>
          <div className="market-grid">
            {related.map((x) => (
              <MarketCard key={x.id} m={x} />
            ))}
          </div>
        </section>
      )}
      <p className="helper mt-7">
        {t(
          '以上价格、事件、成交与深度均为演示数据。时间按设备时区显示。',
          'Simulated prices, events, trades and depth. Times are displayed in your local time zone.',
        )}
      </p>
    </>
  )
}
export default function MarketPage() {
  const { data, t } = useX(),
    params = useSearchParams(),
    m = data.markets.find((x) => x.id === params.get('id'))
  return m ? (
    <Detail
      key={params.toString()}
      m={m}
      initial={Number(params.get('option')) || 0}
      side={params.get('side') === 'NO' ? 'NO' : 'YES'}
      sell={params.has('sell')}
    />
  ) : (
    <Empty title={t('未找到市场', 'Market not found')}>
      <Link className="blue" href="/">
        {t('返回市场', 'Explore markets')}
      </Link>
    </Empty>
  )
}
