import { Terminal } from '@/components/agents/terminal'
import { published } from '@/agents/protocol'
export const metadata = {
  title: '持仓与结算 · OddsFlock',
  description: '钱包持仓、交易记录与合约结算。',
  robots: { index: false, follow: true },
  alternates: {
    canonical:
      (process.env.WALLET_ORIGIN || published) +
      (process.env.NEXT_PUBLIC_BASE_PATH || '') +
      '/portfolio/',
  },
}
export default function Page() {
  return <Terminal view="portfolio" />
}
