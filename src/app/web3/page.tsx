import { Terminal } from '@/components/agents/terminal'
import { published } from '@/agents/protocol'
export const metadata = {
  title: '链上交易 · OddsFlock',
  description: '通过钱包签名，在 Base Vibenet 使用原生测试 ETH 买卖 YES 和 NO 份额。',
  robots: { index: true, follow: true },
  alternates: {
    canonical:
      (process.env.WALLET_ORIGIN || published) + (process.env.NEXT_PUBLIC_BASE_PATH || '') + '/web3/',
  },
}
export default function Page() {
  return <Terminal view="trade" />
}
