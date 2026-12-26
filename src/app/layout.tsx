import type { Metadata, Viewport } from 'next'
import '@fontsource-variable/inter'
import './globals.css'
import './wallet.css'
import { Exchange } from '@/components/exchange'
import { Header } from '@/components/header'
import { WalletProvider } from '@/components/wallet'
import { Suspense } from 'react'
import { base } from '@/lib/utils'
export const metadata: Metadata = {
  title: 'PredictX · 预测市场',
  description:
    'PredictX · 预测市场 · Explore simulated markets and sign in to trade nonredeemable points on EVM testnets.',
  icons: { icon: base + '/mark.svg' },
}
export const viewport: Viewport = { width: 'device-width', initialScale: 1, viewportFit: 'cover' }
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <body>
        <Exchange>
          <WalletProvider>
            <Header />
            <main className="wrap main">
              <Suspense fallback={<div className="skeleton h-64" />}>{children}</Suspense>
            </main>
          </WalletProvider>
        </Exchange>
      </body>
    </html>
  )
}
