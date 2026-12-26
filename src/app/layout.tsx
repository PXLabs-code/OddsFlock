import type { Metadata, Viewport } from 'next'
import '@fontsource-variable/inter'
import './globals.css'
import { Exchange } from '@/components/exchange'
import { Header } from '@/components/header'
import { Suspense } from 'react'
import { base } from '@/lib/utils'
export const metadata: Metadata = {
  title: 'PredictX · 预测市场',
  description: 'PredictX · 模拟预测市场 · Trade event probabilities with virtual credits.',
  icons: { icon: base + '/mark.svg' },
}
export const viewport: Viewport = { width: 'device-width', initialScale: 1, viewportFit: 'cover' }
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <body>
        <Exchange>
          <Header />
          <main className="wrap main">
            <Suspense fallback={<div className="skeleton h-64" />}>{children}</Suspense>
          </main>
        </Exchange>
      </body>
    </html>
  )
}
