import type { Metadata, Viewport } from 'next'
import '@fontsource-variable/inter'
import './globals.css'
export const metadata: Metadata = {
  title: 'OddsFlock · 模拟跟单',
  icons: { icon: (process.env.NEXT_PUBLIC_BASE_PATH || '') + '/mark.svg' },
  robots: { index: false, follow: true },
}
export const viewport: Viewport = { width: 'device-width', initialScale: 1, viewportFit: 'cover' }
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <body>{children}</body>
    </html>
  )
}
