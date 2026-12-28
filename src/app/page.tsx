import { Discover } from '@/components/discover/app'

export const metadata = {
  title: 'OddsFlock · 钱包与 Agent 收益榜',
  description: '查看 Polymarket 公开成交、回放历史、用虚拟资金模拟跟单。',
}

export default function Page() {
  return <Discover published />
}
