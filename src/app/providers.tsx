'use client'

import { useSelectedLayoutSegment } from 'next/navigation'
import { WalletProvider } from '@/components/wallet'

// The Polymarket directory has its own local identities. Do not mount wallet discovery,
// session reads or signature UI on that route.
export function Providers({
  children,
  staticExport,
}: {
  children: React.ReactNode
  staticExport: boolean
}) {
  const segment = useSelectedLayoutSegment()
  return segment === null || segment === 'v4' ? (
    children
  ) : (
    <WalletProvider staticExport={staticExport}>{children}</WalletProvider>
  )
}
