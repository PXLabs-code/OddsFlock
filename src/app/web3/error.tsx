'use client'

import { CircleAlert, RefreshCw } from 'lucide-react'
import { useX } from '@/components/exchange'
import { Button } from '@/components/ui/button'

export default function Web3Error({ retry }: { error: unknown; retry: () => void }) {
  const { t } = useX()
  return (
    <div role="alert" className="center-box">
      <CircleAlert size={32} />
      <h2>{t('链上页面加载中断', 'On-chain view interrupted')}</h2>
      <p>
        {t(
          '如果刚在钱包中确认交易，请先核对钱包记录。重试只会重新读取页面。',
          'If you just confirmed a transaction, check your wallet activity. Retrying only reloads this view.',
        )}
      </p>
      <Button onClick={retry}>
        <RefreshCw />
        {t('重试', 'Try again')}
      </Button>
      <button className="blue text-sm font-medium" onClick={() => window.location.reload()}>
        {t('重新加载整个网站', 'Reload the site')}
      </button>
    </div>
  )
}
