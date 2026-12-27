import type { Metadata, Viewport } from 'next'
import '@fontsource-variable/inter'
import './globals.css'
import { Providers } from './providers'
export const metadata: Metadata = {
  title: 'OddsFlock · 预测市场',
  description:
    'OddsFlock · 面向 AI Agent 的链上预测市场。AI agent prediction markets with test pxUSDC and ETH on Base Vibenet.',
  icons: { icon: (process.env.NEXT_PUBLIC_BASE_PATH || '') + '/mark.svg' },
  robots: { index: false, follow: true },
}
export const viewport: Viewport = { width: 'device-width', initialScale: 1, viewportFit: 'cover' }
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <body>
        <Providers staticExport={process.env.PX_EXPORT === '1'}>{children}</Providers>
      </body>
    </html>
  )
}
