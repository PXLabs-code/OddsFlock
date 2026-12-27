'use client'
import { useSyncExternalStore } from 'react'
import { useWalletUI } from '@/components/wallet-ui'
import { AgentNav } from './navigation'
import { Workspace } from './workspace'
import { OrderProvider } from './orders'
import { Portfolio, Pay, WalletSummary } from './holdings'
import { Receipts } from './receipts'
import { language, navigate, pathPrefix } from './common'
import { published, version } from '@/agents/protocol'
import './agents.css'
import './terminal.css'

export type View = 'trade' | 'portfolio' | 'receipts'
const subscribe = (onChange: () => void) => {
  window.addEventListener('popstate', onChange)
  return () => window.removeEventListener('popstate', onChange)
}
export function Terminal({ view }: { view: View }) {
  const { lang } = useWalletUI()
  const en = lang === 'en'
  const t = language(en)
  const search = useSyncExternalStore(
    subscribe,
    () => window.location.search,
    () => '',
  )
  const params = new URLSearchParams(search)
  // URL hints populate the visible form only. Payment always needs an interactive review and a wallet.
  const id = params.get('market') || ''
  const market = /^[1-9]\d{0,9}$/.test(id) && Number(id) <= 2147483647 ? Number(id) : undefined
  const size = params.get('shares') || ''
  const initial = {
    market,
    no: params.get('side') === 'NO',
    sell: params.get('action') === 'sell',
    qty: /^[1-9]\d{0,4}$/.test(size) && Number(size) <= 10000 ? size : undefined,
  }
  const hash = params.get('hash') || ''
  params.delete('lang')
  return (
    <div className="ax" lang={en ? 'en' : 'zh-CN'}>
      <AgentNav en={en} docs={false} view={view} />
      <main className="ax-bound" id="agent-main">
        <OrderProvider en={en}>
          {view === 'trade' ? (
            <Workspace
              key={params.toString()}
              en={en}
              origin={published}
              initial={initial}
              pay={(order, m) => <Pay en={en} order={order} market={m} />}
              below={(feed, offline) => <WalletSummary en={en} feed={feed} offline={offline} />}
            />
          ) : view === 'portfolio' ? (
            <Portfolio key={market} en={en} initial={market} />
          ) : (
            <Receipts key={hash} en={en} initial={/^0x[0-9a-fA-F]{64}$/.test(hash) ? hash : ''} />
          )}
        </OrderProvider>
      </main>
      <footer className="ax-foot">
        <div className="ax-bound">
          <span>
            OddsFlock <b>v{version}</b> ·{' '}
            {t('开发网实验 · 测试 ETH 无现金价值', 'Devnet experiment · Test ETH has no cash value')}
          </span>
          <nav aria-label={t('更多资源', 'Resources')}>
            <a href={navigate(en, true) + '#safety'}>{t('安全说明', 'Safety')}</a>
            <a href={pathPrefix + '/api/v1/contract/'}>ABI</a>
            <a href={pathPrefix + '/sdk/v2.mjs'} download="v2.mjs">
              ETH SDK
            </a>
          </nav>
        </div>
      </footer>
    </div>
  )
}
