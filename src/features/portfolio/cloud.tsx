import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { Accounts } from '@/features/dashboard/data'
import { Modal, Identity, Gain, time, micro, price, qty, name, Form } from '@/components/bits'
import { key, unit, type Rules } from '@/types/model'
import { quoteLifetime, type Lot, type Strategy } from '@/features/copy-trading/engine'
import { Flight } from '@/components/art'
import { simulateBook } from '@/features/copy-trading/simulation'
import { hasRecentFollow, orderStatus } from '@/features/copy-trading/signal-readiness'
import { mulFloor, safe } from '@/lib/accounting'

export function Legacy({ a }: { a: Accounts }) {
  if (!a.legacy.books.length && !a.legacy.stars.length) return null
  return (
    <details className="legacy panel">
      <summary>
        本机旧记录 · {a.legacy.books.length} 份模拟 · {a.legacy.stars.length} 个收藏
      </summary>
      <p className="hint">
        旧记录保存在当前浏览器，共用设备上的其他使用者也能查看。旧本金与历史成交单独保留，未计入统一账户。
      </p>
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
              disabled={a.cloud.busy || !a.cloud.data}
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
  const [editing, edit] = useState<{ plan: Strategy; revision: number }>()
  const [rules, change] = useState<Rules>()
  const [closing, close] = useState<{ lot: Lot; revision: number }>()
  const [filter, select] = useState('')
  // A visible, offline page must also retire time-limited bids when the
  // next server refresh fails.
  const [expiredAt, expire] = useState(0)
  useEffect(() => {
    if (!data) return
    const expiration = Math.min(
      ...data.account.lots
        .filter((h) => (h.bid !== null || h.liquid) && h.marked + quoteLifetime + 1 > expiredAt)
        .map((h) => h.marked + quoteLifetime + 1),
    )
    if (!Number.isFinite(expiration)) return
    const timer = setTimeout(
      () => expire(Math.floor(Date.now() / 1000)),
      Math.max(0, expiration * 1000 - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [data, expiredAt])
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
  const book = {
    ...data.account,
    lots: data.account.lots.map((h) =>
      h.marked + quoteLifetime < expiredAt ? { ...h, bid: null, liquid: undefined } : h,
    ),
  }
  const value = (h: Lot) => mulFloor(h.shares, h.bid ?? 0, unit)
  const equity = book.lots.some((h) => h.bid === null)
    ? null
    : safe(book.lots.reduce((n, h) => n + BigInt(value(h)), BigInt(book.cash)))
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
          <span>模拟总资产 (USD) · 买一参考估值</span>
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
          const status =
            p.signalVersion &&
            orderStatus({
              ...p,
              filled: hasRecentFollow(data.history, id, p.since, p.checked),
            })
          const progress = status
            ? status.through && '同步至 ' + time(status.through)
            : p.paused
              ? '已暂停跟随'
              : '同步至 ' + time(p.checked)
          return (
            <div className="strategy" key={id}>
              <div>
                <Identity t={p.target}>
                  {status && <span className="badge">{status.label}</span>}
                </Identity>
                <small>
                  {progress && progress + ' · '}
                  {r.mode === 'fixed' ? '$' + r.value + ' / 笔' : r.value + '% · 上限 $' + r.cap} · 止盈{' '}
                  {r.take ? r.take + '%' : '关闭'} · 止损 {r.stop ? r.stop + '%' : '关闭'}
                </small>
                {p.target.source === 'wallet' && (
                  <small>
                    {status
                      ? '仅跟随已核验订单。' + status.detail
                      : p.activityVersion
                        ? '测试策略 · 使用公开成交，未逐单核验'
                        : '原策略 · 公开成交参考，未逐单核验'}
                  </small>
                )}
                {p.warning && <p className="loss">{p.warning}</p>}
              </div>
              <div className="inline">
                <button
                  className="outline"
                  disabled={c.busy}
                  onClick={() => {
                    edit({ plan: p, revision: data.revision })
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
                    disabled={c.busy}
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
                {h.bid === null ? '暂无' : price(h.bid)}
                {h.marked > 0 && ' · ' + time(h.marked)}
              </small>
              {h.liquid && (
                <small>
                  按已见买盘可卖 {qty(h.liquid.shares)} 份，预计收回 {micro(h.liquid.amount)}
                  {h.liquid.shares < h.shares &&
                    ' · 剩余 ' + qty(h.shares - h.liquid.shares) + ' 份缺少深度'}
                </small>
              )}
            </div>
            <div className="inline">
              {h.bid === null ? '待估值' : <Gain value={(value(h) - h.cost) / unit} />}
              <button
                className="outline"
                disabled={c.busy}
                onClick={() => close({ lot: h, revision: data.revision })}
              >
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
                {sourceName(r.target)} · {time(r.at)}
              </small>
              {r.cashAfter !== undefined && (
                <details className="hint">
                  <summary>账本明细</summary>
                  <small>
                    成交 {qty(r.shares ?? 0)} 份 · 成本 {micro(r.basis ?? 0, 6)} · 余额{' '}
                    {micro(r.cashAfter, 6)}
                  </small>
                  {r.sourceAt && (
                    <small>
                      来源成交 {time(r.sourceAt)} · 价量金额 {micro(r.sourceAmount ?? 0, 6)}
                      {r.reportedAmount !== undefined && ' · 公开成交额 ' + micro(r.reportedAmount, 6)}
                    </small>
                  )}
                  {r.sourceBefore !== undefined && (
                    <small>
                      原账户卖出 {qty(r.sourceShares ?? 0)} / {qty(r.sourceBefore)} 份
                      {r.eligibleShares !== undefined &&
                        ' · 对应跟单持仓 ' + qty(r.eligibleShares) + ' 份'}
                    </small>
                  )}
                  {r.quoteAt && <small>行情 {time(r.quoteAt)}</small>}
                  {r.rule && (
                    <small>
                      规则版本 {r.rulesVersion} ·{' '}
                      {r.rule.mode === 'fixed'
                        ? '$' + r.rule.value + ' / 笔'
                        : r.rule.value + '% · 上限 $' + r.rule.cap}{' '}
                      · 市场上限 ${r.rule.limit}
                    </small>
                  )}
                </details>
              )}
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
            {closing.lot.title} · {closing.lot.outcome}
          </p>
          <p>按最新买盘卖出最多 {qty(closing.lot.shares)} 份，深度不足时保留剩余持仓。</p>
          <p>成交后跳过该方向在本次平仓前的旧信号。继续跟单时，之后的新买单仍可能开仓。</p>
          {closing.revision !== data.revision && (
            <p className="loss">账户已更新，请关闭弹窗后重新核对持仓。</p>
          )}
          {c.error && <p className="loss">{c.error}</p>}
          <button
            className="primary"
            disabled={c.busy || closing.revision !== data.revision}
            onClick={async () => {
              const { target: id, asset, shares: maxShares } = closing.lot
              if (await c.command({ action: 'close', id, asset, maxShares }, closing.revision))
                close(undefined)
            }}
          >
            确认平仓
          </button>
        </Modal>
      )}
      {editing && rules && (
        <Modal title="调整跟单参数" close={() => edit(undefined)}>
          <Form
            t={editing.plan.target}
            rules={rules}
            signalVersion={editing.plan.signalVersion}
            change={change}
            existing={false}
            hosted
            locked
            adjusting
            disabled={c.busy || editing.revision !== data.revision}
            start={async () => {
              if (
                await c.command(
                  { action: 'adjust', id: key(editing.plan.target), rules },
                  editing.revision,
                )
              )
                edit(undefined)
            }}
          />
          <p className="hint">
            新参数仅用于保存后发生的跟单成交。调低市场上限和已有持仓的风控参数立即生效。
          </p>
          {editing.revision !== data.revision && <p className="loss">账户已更新，请重新打开调整窗口。</p>}
          {c.error && <p className="loss">{c.error}</p>}
        </Modal>
      )}
    </div>
  )
}
