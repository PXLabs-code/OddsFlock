// AUTH-01 is open. There is deliberately no browser flag, URL parameter or
// request header capable of enabling wallet writes on a public origin.
export function walletReadOnly(origin: string, stop?: string) {
  if (stop && stop !== '0') return true
  try {
    const url = new URL(origin)
    return (
      url.origin !== origin ||
      !['http:', 'https:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    )
  } catch {
    return true
  }
}

export type WalletBlock = 'risk' | 'readOnly'
const riskKey = 'predictx.wallet.risk.v1'
const stores = ['localStorage', 'sessionStorage'] as const
let blocked: WalletBlock | null = null
let channel: BroadcastChannel | undefined
const listeners = new Set<() => void>()

// Only an explicit risk verdict is persisted. A maintenance stop can be
// lifted by the server and a reload. Neither value is an authentication hint.
export function walletBlockReason(): WalletBlock | null {
  if (typeof document === 'undefined') return null
  if (blocked === 'risk') return blocked
  for (const store of stores) {
    try {
      if (window[store].getItem(riskKey) === '1') return 'risk'
    } catch {
      // Privacy settings may allow session storage only.
    }
  }
  return blocked ?? (walletReadOnly(window.location.origin) ? 'readOnly' : null)
}

export function walletBlocked() {
  return walletBlockReason() !== null
}

function latch(reason: WalletBlock) {
  if (blocked === 'risk' || blocked === reason) return false
  blocked = reason
  if (reason === 'risk') {
    for (const store of stores) {
      try {
        window[store].setItem(riskKey, '1')
        if (window[store].getItem(riskKey) === '1') break
      } catch {
        // Try the next store, including when a live tab received the verdict.
      }
    }
  }
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // A stale subscriber must not suppress the stop in other views.
    }
  }
  return true
}

export function blockWallet(reason: WalletBlock = 'risk') {
  if (typeof document === 'undefined' || !latch(reason)) return
  try {
    channel?.postMessage(reason)
  } catch {
    // Never let notification failures reopen the current page.
  }
}

function onRiskStorage(event: StorageEvent) {
  if (event.key === riskKey && event.newValue === '1') latch('risk')
}

export function subscribeWalletBlock(listener: () => void) {
  listeners.add(listener)
  if (listeners.size === 1) {
    window.addEventListener('storage', onRiskStorage)
    try {
      channel = new BroadcastChannel(riskKey)
      channel.onmessage = ({ data }) => {
        if (data === 'risk' || data === 'readOnly') latch(data)
      }
    } catch {
      // Storage events still cover browsers without BroadcastChannel.
    }
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      window.removeEventListener('storage', onRiskStorage)
      channel?.close()
      channel = undefined
    }
  }
}
