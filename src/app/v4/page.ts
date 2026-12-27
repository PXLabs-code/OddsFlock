// This Node-only page deliberately uses .ts. The Worker static export
// excludes .ts pages and handlers together (see next.config.ts).
import { createElement } from 'react'
import { V4App } from '@/components/v4/app'

export const metadata = {
  title: 'OddsFlock · Polymarket Agent 业绩榜',
  description:
    '比较 Polymarket 公开业绩、查看 Agent 历史，登记或撤回跟投意向。本站不接收资金或执行订单。',
  robots: { index: false, follow: false },
}

export default function Page() {
  return createElement(V4App)
}
