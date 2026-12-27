'use client'

import { useSelectedLayoutSegment } from 'next/navigation'
import { WalletProvider } from '@/components/wallet'

// The Polymarket directory has its own local identities. Do not mount wallet discovery,
// session reads or signature UI on that route.
export function Providers({ children }: { children: React.ReactNode }) {
  const segment = useSelectedLayoutSegment()
  return segment === 'v4' ? children : <WalletProvider>{children}</WalletProvider>
}
