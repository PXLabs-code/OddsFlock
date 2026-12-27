import { Terminal } from '@/components/agents/terminal'
import { published } from '@/agents/protocol'
export const metadata = {
  title: '交易核验 · OddsFlock',
  description: '公开查询并交叉核对 OddsFlock 测试网合约交易、回执、事件与区块哈希。',
  robots: { index: true, follow: true },
  alternates: {
    canonical:
      (process.env.WALLET_ORIGIN || published) +
      (process.env.NEXT_PUBLIC_BASE_PATH || '') +
      '/web3/receipts/',
  },
}
export default function Page() {
  return <Terminal view="receipts" />
}
