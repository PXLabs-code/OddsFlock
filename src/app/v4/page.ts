// Node-only. The static Worker never imports the lab or the public feed adapter.
import { createElement } from 'react'
import { V4App } from '@/components/v4/app'
import { Discover } from '@/components/discover/app'

export const metadata = {
  title: 'OddsFlock · 钱包与 Agent 收益榜',
  description: '查看 Polymarket 公开成交、历史操作、用虚拟资金模拟跟单。',
  robots: { index: false, follow: false },
}

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const q = await searchParams
  // Keep old local registry, research and V5 book links working.
  if (
    q.lang === 'en' ||
    ['legacy', 'scope', 'period', 'metric', 'tab', 'agent', 'creator'].some((k) => q[k])
  )
    return createElement(V4App)
  return createElement(Discover)
}
