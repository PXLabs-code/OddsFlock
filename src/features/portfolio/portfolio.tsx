import { useEffect, useState } from 'react'
import { Bell, Pause, Play, RefreshCw, Trash2 } from 'lucide-react'
import { type Target, key } from '@/types/model'
import { type Book, simulateBook } from '@/features/copy-trading/simulation'
import { Flight } from '@/components/art'
import { type Accounts, bookMessageId, read, now } from '@/features/dashboard/data'
import { orderStatus } from '@/features/copy-trading/signal-readiness'
import { Identity, name, time, micro, price, Modal } from '@/components/bits'
import { Ledger } from '@/features/trading/detail'

export function Portfolio({
  a,
  current,
  select,
  home,
  configure,
}: {
  a: Accounts
  current: string
  select: (v: string) => void
  home: () => void
  configure: (b: Book) => void
}) {
  const { books } = a.saved
  const b = books.find((x) => key(x.target) === current) ?? books[0]
  const [confirm, ask] = useState(false)
  if (!b)
    return (
      <div className="panel empty">
        <h2>还没有模拟跟单</h2>
        <p>先选择一个公开钱包或 Agent，可先查看历史操作。</p>
        <button className="primary" onClick={home}>
          查看收益榜
        </button>
      </div>
    )
  const id = key(b.target)
  const r = b.rules,
    result = simulateBook(b)
  const warning = !b.paused ? a.messages[bookMessageId(b)] : undefined
  const status =
    b.signalVersion &&
    orderStatus({
      paused: b.paused,
      since: b.since,
      checked: b.updated,
      filled: result.entries.some(
        (e) => !e.skip && e.size > 0 && e.fill.at > b.since && e.fill.at <= b.updated,
      ),
      warning,
    })
  const progress = status
    ? status.through && '同步至 ' + time(status.through)
    : b.updated > b.started
      ? '同步至 ' + time(b.updated)
      : '等待同步'
  const toggle = () => {
    const at = now()
    a.save((s) => ({
      ...s,
      books: s.books.map((x) =>
        key(x.target) === id ? { ...x, paused: !x.paused, since: at, updated: at } : x,
      ),
    }))
  }
  return (
    <div className="column">
      {books.length > 1 && (
        <div className="book-select">
          {books.map((x) => (
            <button
              key={key(x.target)}
              className="outline"
              aria-pressed={x === b}
              onClick={() => select(key(x.target))}
            >
              {name(x.target)}
            </button>
          ))}
        </div>
      )}
      <div className="portfolio">
        <div className="night assets">
          <Flight />
          <span>模拟总资产 (USD)</span>
          <h2>{result.equity === null ? '待估值' : micro(result.equity)}</h2>
          <span>
            初始本金 {micro(result.initial)}　 {result.profit === null ? '已实现' : '累计盈亏'}{' '}
            {micro(result.profit ?? result.realized)}
          </span>
        </div>
        <div className="panel summary">
          <div className="split">
            <Identity t={b.target}>
              <span className="badge">{status ? status.label : b.paused ? '已暂停' : '模拟中'}</span>
            </Identity>
            <div className="inline">
              <button className="outline" onClick={toggle}>
                {b.paused ? <Play size={15} /> : <Pause size={15} />}
                {b.paused ? '继续跟单' : '暂停跟单'}
              </button>
              <button
                title="刷新跟单"
                aria-label="刷新跟单"
                className="icon"
                disabled={b.paused}
                onClick={a.refresh}
              >
                <RefreshCw size={16} />
              </button>
              {b.paused && (
                <button title="删除模拟" className="icon" onClick={() => ask(true)}>
                  <Trash2 size={16} />
                </button>
              )}
            </div>
          </div>
          <p className="hint">
            开始于 {time(b.started)} · {progress && progress + ' · '}
            {b.target.source === 'agent' ? 'Olas' : 'Polymarket'}
          </p>
          {status?.detail && <small>{status.detail}</small>}
          <div className="split">
            <span>
              {r.mode === 'fixed' ? '每笔 $' + r.value : '按比例 ' + r.value + '% · 上限 $' + r.cap} ·{' '}
              {r.sync ? '同步卖出' : '只买入'}
            </span>
            <button className="link" onClick={() => configure(b)}>
              调整参数
            </button>
          </div>
        </div>
      </div>
      {warning && (
        <p role="status" className="loss">
          {warning}
        </p>
      )}
      <div className="panel history">
        <Ledger result={result} />
        <p className="hint">
          本机虚拟账户 · 打开页面时每分钟同步，重新打开时尝试补读。暂停期间不追单。
          {b.signalVersion
            ? '仅跟随已核验订单，按最新盘口一档深度模拟，未计额外费用。'
            : '原策略按公开原单价格计算，未逐单核验，未计延迟、滑点和额外费用。'}
        </p>
      </div>
      {confirm && (
        <Modal title="删除这份模拟？" close={() => ask(false)}>
          <p>将永久移除此账户的本机模拟记录。</p>
          <button
            className="primary"
            onClick={() => {
              a.save((s) => ({ ...s, books: s.books.filter((x) => key(x.target) !== id) }))
              ask(false)
            }}
          >
            确认删除
          </button>
        </Modal>
      )}
    </div>
  )
}

export function AlertPanel({
  a,
  target,
  close,
}: {
  a: Accounts
  target: Target | null
  close: () => void
}) {
  const [code, input] = useState(''),
    [info, status] = useState(''),
    [busy, wait] = useState(false)
  const [available, offer] = useState<boolean | null>(null)
  useEffect(() => {
    const c = new AbortController()
    void read<{ alerts: boolean }>({ source: 'wallet', action: 'plans' }, c.signal)
      .then((x) => offer(x.alerts))
      .catch(() => {
        if (!c.signal.aborted) offer(false)
      })
    return () => c.abort()
  }, [])
  const enabled = target && a.saved.alerts.some((x) => key(x.target) === key(target))
  function toggle(t: Target) {
    const at = now()
    a.save((s) => ({
      ...s,
      alerts: s.alerts.some((x) => key(x.target) === key(t))
        ? s.alerts.filter((x) => key(x.target) !== key(t))
        : [
            {
              target: { address: t.address, name: t.name, source: t.source },
              since: at,
              updated: at,
              recent: [],
            },
            ...s.alerts,
          ],
    }))
  }
  async function verify() {
    wait(true)
    try {
      await read({ source: 'wallet', action: 'access' }, undefined, code)
      a.authorize(code)
      input('')
      status('')
    } catch {
      status('凭证无效或暂时无法核验，请联系订阅管理员。')
    } finally {
      wait(false)
    }
  }
  return (
    <Modal title="钱包操作提醒" close={close}>
      <p>
        免费使用双榜、逐笔详情、历史操作和模拟跟单。订阅可接收榜单钱包的新成交提醒。真实资金跟单尚未开放。
      </p>
      {target && <Identity t={target} />}
      {!a.pass && !available ? (
        <p role="status">
          {available === null
            ? '正在核对服务状态…'
            : '当前站点暂未开放订阅提醒。榜单、历史操作和模拟跟单可免费使用。'}
        </p>
      ) : !a.pass ? (
        <>
          <label>
            订阅凭证
            <input
              className="field"
              autoComplete="off"
              placeholder="仅输入 OddsFlock 订阅码"
              type="password"
              value={code}
              onChange={(e) => input(e.target.value.trim())}
            />
          </label>
          <small>请勿输入钱包密钥。关闭或刷新页面后需重新验证。</small>
          <button className="primary" disabled={busy || !code} onClick={verify}>
            验证订阅
          </button>
        </>
      ) : (
        <>
          {target && (
            <button className="primary" onClick={() => toggle(target)}>
              {enabled ? '关闭该钱包提醒' : '开启该钱包提醒'}
            </button>
          )}
          <small>在此页面打开期间，每分钟检查新成交。通知可能延迟，不保证后台送达。</small>
          <button
            className="outline"
            onClick={async () => {
              try {
                status(
                  (await Notification.requestPermission()) === 'granted'
                    ? '已允许浏览器通知'
                    : '未授权，仍可查看站内消息',
                )
              } catch {
                status('当前浏览器仅支持站内消息')
              }
            }}
          >
            <Bell size={15} />
            允许浏览器通知
          </button>
          {a.saved.alerts.length === 0 && <p>在钱包详情中选择「操作提醒」添加关注。</p>}
          {a.saved.alerts.map((w) => (
            <section key={key(w.target)}>
              <div className="split">
                <b>{name(w.target)}</b>
                <button className="link" onClick={() => toggle(w.target)}>
                  取消提醒
                </button>
              </div>
              <p className="hint">
                {a.messages['alerts' + key(w.target)] || '检查至 ' + time(w.updated)}
              </p>
              {w.recent.length === 0 && <small>等待该钱包的新交易</small>}
              {w.recent.map((f) => (
                <div className="receipt" key={f.id}>
                  <small>
                    {time(f.at)} · {f.side === 'BUY' ? '买入' : '卖出'} {f.outcome} · {price(f.price)} ·{' '}
                    {micro(f.amount)}
                  </small>
                  {f.title}
                </div>
              ))}
            </section>
          ))}
          <button className="link" onClick={() => a.authorize('')}>
            退出订阅会话
          </button>
        </>
      )}
      {info && <p role="status">{info}</p>}
    </Modal>
  )
}
