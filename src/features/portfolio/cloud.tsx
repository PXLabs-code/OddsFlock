import { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { Accounts } from '@/features/dashboard/data'
import { Modal, Identity, Gain, time, micro, price, qty, name, Form } from '@/components/bits'
import { key, unit, type Rules } from '@/types/model'
import { type Lot, type Strategy } from '@/features/copy-trading/engine'
import { Flight } from '@/components/art'
import { simulateBook } from '@/features/copy-trading/simulation'

export function Legacy({ a }: { a: Accounts }) {
  if (!a.legacy.books.length && !a.legacy.stars.length) return null
  return (
    <details className="legacy panel">
      <summary>
        本机旧记录 · {a.legacy.books.length} 份模拟 · {a.legacy.stars.length} 个收藏
      </summary>
      <p className="hint">旧本金与历史成交独立保留，未计入统一账户。请重新选择要跟随的账户。</p>
      {a.legacy.books.map((b) => {
        const r = simulateBook(b)
        return (
          <p key={key(b.target)}>
            {name(b.target)} · 原本金 {micro(r.initial)} ·{' '}
            {r.equity === null ? '待估值' : micro(r.equity)}
          </p>
        )
      })}
      {a.legacy.stars.map((t) => (
        <div key={key(t)} className="split">
          <Identity t={t} />
          {!a.saved.stars.some((x) => key(x) === key(t)) && (
            <button
              className="outline"
              onClick={() => void a.cloud.command({ action: 'favorite', target: t, enabled: true })}
            >
              存入收藏
            </button>
          )}
        </div>
      ))}
    </details>
  )
}

export function Unified({ a, home }: { a: Accounts; home: () => void }) {
  const c = a.cloud,
    data = c.data
  const [editing, edit] = useState<Strategy>()
  const [rules, change] = useState<Rules>()
  const [closing, close] = useState<Lot>()
  const [filter, select] = useState('')
  if (!data)
    return (
      <>
        <div className="panel empty">
          <h2>统一模拟账户</h2>
          <p>多个钱包共用一份本金。登录后可查看持仓与成交记录。</p>
          <button className="primary" onClick={() => c.setLogin(true)}>
            登录 / 注册
          </button>
        </div>
        <Legacy a={a} />
      </>
    )
  const book = data.account
  const value = (h: Lot) => Math.floor((h.shares * (h.bid ?? 0)) / unit)
  const equity = book.lots.some((h) => h.bid === null)
    ? null
    : book.cash + book.lots.reduce((n, h) => n + value(h), 0)
  const sourceName = (id: string) => {
    const p = book.plans.find((x) => key(x.target) === id)
    return p ? name(p.target) : id.slice(0, 14) + '…'
  }
  const lots = book.lots.filter((h) => !filter || h.target === filter)
  const entries = data.history.filter((e) => !filter || e.target === filter)
  const perform = async (action: string, id: string, extra = {}) => c.command({ action, id, ...extra })
  return (
    <div className="column unified">
      <div className="portfolio">
        <div className="night assets">
          <Flight />
          <span>模拟总资产 (USD)</span>
          <h2>{!book.capital ? '等待首次跟单' : equity === null ? '待估值' : micro(equity)}</h2>
          <span>
            共用本金 {micro(book.capital)}　已实现 {micro(book.realized)}
          </span>
        </div>
        <section className="panel summary">
          <div className="split">
            <h3>账户概览</h3>
            <button className="icon" aria-label="刷新跟单" onClick={() => void c.request()}>
              <RefreshCw size={16} />
            </button>
          </div>
          <div className="split">
            <span>可用余额</span>
            <strong>{micro(book.cash)}</strong>
          </div>
          <div className="split">
            <span>单个市场最大投入</span>
            <strong>{book.limit ? micro(book.limit) : '尚未设置'}</strong>
          </div>
          <div className="split">
            <span>累计盈亏</span>
            {equity === null ? '待估值' : <Gain value={(equity - book.capital) / unit} />}
          </div>
        </section>
      </div>
      {c.profile?.failed && <p className="loss">本轮行情未完整返回，已保留账户，等待自动重试。</p>}
      <section className="panel history">
        <div className="split">
          <h3>跟单账户 · {book.plans.length}</h3>
          <button className="outline" onClick={home}>
            添加跟单
          </button>
        </div>
        {book.plans.map((p) => {
          const id = key(p.target),
            r = p.rules
          return (
            <div className="strategy" key={id}>
              <div>
                <Identity t={p.target} />
                <small>
                  {p.paused ? '已暂停跟随' : '同步至 ' + time(p.checked) + ' UTC'} ·{' '}
                  {r.mode === 'fixed' ? '$' + r.value + ' / 笔' : r.value + '% · 上限 $' + r.cap} · 止盈{' '}
                  {r.take ? r.take + '%' : '关闭'} · 止损 {r.stop ? r.stop + '%' : '关闭'}
                </small>
                {p.warning && <p className="loss">{p.warning}</p>}
              </div>
              <div className="inline">
                <button
                  className="outline"
                  disabled={c.busy}
                  onClick={() => {
                    edit(p)
                    change({ ...r, capital: book.capital / unit, limit: book.limit / unit })
                  }}
                >
                  调整参数
                </button>
                <button className="outline" disabled={c.busy} onClick={() => void perform('pause', id)}>
                  {p.paused ? '继续跟单' : '暂停跟单'}
                </button>
                {p.paused && !book.lots.some((h) => h.target === id) && (
                  <button
                    className="outline"
                    onClick={async () => {
                      if (await perform('remove', id)) select('')
                    }}
                  >
                    移除
                  </button>
                )}
              </div>
            </div>
          )
        })}
        <small>暂停后停止跟随新的买卖，已有仓位仍执行止盈、止损和结算。</small>
      </section>
      <section className="panel history">
        <div className="split">
          <h3>模拟持仓 · {lots.length}</h3>
          <select
            className="field"
            aria-label="跟单来源"
            value={filter}
            onChange={(e) => select(e.target.value)}
          >
            <option value="">全部来源</option>
            {book.plans.map((p) => (
              <option key={key(p.target)} value={key(p.target)}>
                {name(p.target)}
              </option>
            ))}
          </select>
        </div>
        {!lots.length && <div className="empty">暂无模拟持仓</div>}
        {lots.map((h) => (
          <div className="strategy" key={h.target + h.asset}>
            <div>
              <b>
                {h.title} · {h.outcome}
              </b>
              <small>
                {sourceName(h.target)} · {qty(h.shares)} 份 · 成本 {micro(h.cost)} · 买一{' '}
                {h.bid === null ? '暂无' : price(h.bid)} · {time(h.marked)} UTC
              </small>
            </div>
            <div className="inline">
              {h.bid === null ? '待估值' : <Gain value={(value(h) - h.cost) / unit} />}
              <button className="outline" onClick={() => close(h)}>
                手动平仓
              </button>
            </div>
          </div>
        ))}
        <h3>近期跟单明细</h3>
        {!entries.length && <p className="hint">暂无操作</p>}
        {entries.map((r, i) => (
          <div className="strategy" key={i}>
            <div>
              <b>
                {r.action} · {r.title} · {r.outcome}
              </b>
              <small>
                {sourceName(r.target)} · {time(r.at)} UTC
              </small>
            </div>
            <div className="inline">
              {r.price !== null && (
                <>
                  {price(r.price)} · {micro(r.amount)} <Gain value={r.gain / unit} />
                </>
              )}
            </div>
          </div>
        ))}
      </section>
      <Legacy a={a} />
      {closing && (
        <Modal title="确认模拟平仓" close={() => close(undefined)}>
          <p>
            {closing.title} · {closing.outcome}
          </p>
          <p>按最新买盘卖出最多 {qty(closing.shares)} 份，深度不足时保留剩余持仓。</p>
          {c.error && <p className="loss">{c.error}</p>}
          <button
            className="primary"
            disabled={c.busy}
            onClick={async () => {
              if (await perform('close', closing.target, { asset: closing.asset })) close(undefined)
            }}
          >
            确认平仓
          </button>
        </Modal>
      )}
      {editing && rules && (
        <Modal title="调整跟单参数" close={() => edit(undefined)}>
          <Form
            t={editing.target}
            rules={rules}
            change={change}
            existing={false}
            hosted
            locked
            adjusting
            start={async () => {
              if (await perform('adjust', key(editing.target), { rules })) edit(undefined)
            }}
          />
          {c.error && <p className="loss">{c.error}</p>}
        </Modal>
      )}
    </div>
  )
}
