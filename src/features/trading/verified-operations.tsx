import { useEffect, useState } from 'react'
import {
  operationStream,
  validOperations,
  type Operations,
  type Sort,
} from '@/features/reconciliation/operations'
import { validateWire, type Wire } from '@/features/reconciliation/publications'
import { exactMoney } from '@/features/reconciliation/public-view'
import { read, now } from '@/features/dashboard/data'
import { time } from '@/components/bits'
import { requestSignal } from '@/lib/request-signal'

type Props = { audit: string; wallet: string; period: string; start: number; end: number }
type State = { data?: Operations; message?: string }
export function VerifiedOperations({ audit, wallet, period, start, end }: Props) {
  const [sort, order] = useState<Sort>('latest')
  const [{ data, message }, set] = useState<State>({})
  useEffect(() => {
    const c = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const wire = await read<Wire<Operations>>(
          { action: 'operations', audit },
          requestSignal(c.signal, 5000),
        )
        if (c.signal.aborted) return
        if (wire?.status === 'PENDING') {
          set({ message: '该周期的订单明细尚未生成。' })
          return
        }
        if (
          wire?.status !== 'VERIFIED' ||
          !(await validateWire(wire, operationStream(audit), now(), validOperations))
        )
          throw Error('UNAVAILABLE')
        const { body, expires } = wire.frame
        if (
          body.auditId !== audit ||
          body.wallet !== wallet ||
          body.period !== period ||
          wire.frame.start !== start ||
          wire.frame.cutoff !== end ||
          expires <= now()
        )
          throw Error('SCOPE')
        if (c.signal.aborted) return
        set({ data: body })
        timer = setTimeout(
          () => set({ message: '明细已过期，请刷新榜单。' }),
          Math.max(1, expires * 1000 - Date.now()),
        )
      } catch {
        if (!c.signal.aborted) set({ message: '无法确认该周期的成交明细，请稍后重试。' })
      }
    }
    void load()
    return () => {
      c.abort()
      clearTimeout(timer)
    }
  }, [audit, wallet, start, end, period])
  if (!data)
    return (
      <p role="status" className="hint">
        {message ?? '正在读取已核对的订单…'}
      </p>
    )
  const lookup = new Map(data.rows.map((r) => [r.sequence, r]))
  return (
    <div className="verified-operations">
      <div className="history-filter inline">
        <span>
          {data.total} 笔成交，其中卖出 {data.closed} 笔
        </span>
        <select aria-label="链上成交排序" value={sort} onChange={(e) => order(e.target.value as Sort)}>
          <option value="latest">时间从新到旧</option>
          <option value="earliest">时间从旧到新</option>
          <option value="gain">卖出盈亏从高到低</option>
          <option value="loss">卖出盈亏从低到高</option>
          <option value="rateHigh">卖出收益率从高到低</option>
          <option value="rateLow">卖出收益率从低到高</option>
        </select>
      </div>
      <p className="hint">
        每种排序最多显示 100
        笔。卖出盈亏按所得减去本次费用和先进先出成本计算，卖出收益率以该成本为分母。买入费用在买入时单独扣除。逐笔结果未扣除期初浮盈，不能直接相加作为周期收益。
      </p>
      {!data.index[sort].length && <p className="empty">本周期没有符合此排序条件的成交。</p>}
      <ol>
        {data.index[sort].map((n) => {
          const r = lookup.get(n)!
          return (
            <li key={n}>
              <div>
                <strong>
                  {r.side === 'BUY' ? '买入' : '卖出'} {exactMoney(r.quantity, undefined, 6).slice(1)} 份
                </strong>
                <span>{time(r.at)} 本地时间</span>
                <span title={r.token}>
                  代币 {r.token.length > 20 ? r.token.slice(0, 9) + '…' + r.token.slice(-8) : r.token}
                </span>
                <a
                  href={'https://polygonscan.com/tx/' + r.tx + '#eventlog'}
                  target="_blank"
                  rel="noreferrer"
                >
                  交易日志 #{r.log}
                </a>
              </div>
              <div>
                <span>成交额 {exactMoney(r.gross, undefined, 6)}</span>
                <span>费用 {exactMoney(r.fee, undefined, 6)}</span>
                {r.realized !== null && (
                  <>
                    <span>成本 {exactMoney(r.basis, undefined, 6)}</span>
                    <strong>
                      卖出盈亏 {exactMoney(r.realized, undefined, 6)} · {exactMoney(r.realized, r.basis)}
                    </strong>
                  </>
                )}
              </div>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
