import { useEffect, useState } from 'react'
import { time } from '@/components/bits'
import { readOrders } from './data'
import { requestSignal } from '@/lib/request-signal'

type Probe = { address: string }
const unavailable = {
  PENDING: '暂无已核验订单数据',
  INCOMPLETE: '暂时无法获取订单数据',
  INVALID: '订单数据未通过核验',
  STALE: '订单数据已过期',
}

// The desktop rail and mobile dialog share one on-demand request. Never
// probe every ranking row or reuse a pre-save response for a simulation.
export function useOrderPreview(address?: string) {
  const [probe, request] = useState<Probe>()
  const [result, show] = useState<{ probe: Probe; message: string }>()
  if (probe && probe.address !== address) request(undefined)
  useEffect(() => {
    if (!probe) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const display = (message: string) => {
      if (!controller.signal.aborted) show({ probe, message })
    }
    const signal = requestSignal(controller.signal, 5000)
    void readOrders(probe.address, signal)
      .then((wire) => {
        if (controller.signal.aborted) return
        if (wire.status !== 'VERIFIED') return display(unavailable[wire.status])
        const remaining = wire.frame.expires * 1000 - Date.now()
        if (remaining <= 0) return display(unavailable.STALE)
        display('订单数据已核验至 ' + time(wire.frame.cutoff))
        timer = setTimeout(() => display(unavailable.STALE), remaining)
      })
      .catch(() => display(unavailable.INCOMPLETE))
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [probe])
  return {
    check: (target: string) => request({ address: target }),
    checking: !!probe && result?.probe !== probe,
    message: probe && result?.probe === probe ? result.message : undefined,
  }
}
