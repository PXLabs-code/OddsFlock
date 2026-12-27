'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { usePathname } from 'next/navigation'
import { useCallback, useRef, useSyncExternalStore, type ReactNode } from 'react'

type Language = 'zh' | 'en'

export function walletLanguage(
  path: string,
  queryLanguage: string | null,
  storedLanguage: string | null,
): Language {
  if (/^\/en(?:\/|$)/.test(path)) return 'en'
  if (!/^\/(web3|portfolio)(?:\/|$)/.test(path)) return 'zh'
  if (queryLanguage === 'en' || queryLanguage === 'zh') return queryLanguage
  return storedLanguage === 'en' ? 'en' : 'zh'
}

function preferredLanguage(path: string): Language {
  const language = new URLSearchParams(location.search).get('lang')
  let stored = null
  try {
    stored = localStorage.getItem('px-lang')
  } catch {}
  return walletLanguage(path, language, stored)
}

function subscribe(refresh: () => void) {
  const sync = (event: StorageEvent) => {
    if (!event.key || event.key === 'px-lang') refresh()
  }
  window.addEventListener('storage', sync)
  window.addEventListener('pageshow', refresh)
  window.addEventListener('popstate', refresh)
  window.addEventListener('px:language', refresh)
  return () => {
    window.removeEventListener('storage', sync)
    window.removeEventListener('pageshow', refresh)
    window.removeEventListener('popstate', refresh)
    window.removeEventListener('px:language', refresh)
  }
}

export function useWalletUI() {
  const path = usePathname()
  const lang = useSyncExternalStore(
    subscribe,
    () => preferredLanguage(path),
    () => walletLanguage(path, null, null),
  )
  const t = useCallback((zh: string, en: string) => (lang === 'en' ? en : zh), [lang])
  return { t, lang }
}

export function WalletModal({
  title,
  open,
  close,
  children,
}: {
  title: string
  open: boolean
  close: () => void
  children: ReactNode
}) {
  const { t, lang } = useWalletUI()
  const source = useRef<HTMLElement | null>(null)
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="wallet-overlay" />
        <Dialog.Content
          className="wallet-modal"
          lang={lang === 'en' ? 'en' : 'zh-CN'}
          onOpenAutoFocus={() => {
            source.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            const trigger = source.current
            const fallback = document.querySelector<HTMLElement>('.top-wallet')
            const target =
              trigger?.isConnected && trigger !== document.body && !trigger.matches(':disabled')
                ? trigger
                : fallback
            target?.focus({ preventScroll: true })
          }}
        >
          <div className="wallet-titlebar">
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Close aria-label={t('关闭', 'Close')}>
              <X size={19} />
            </Dialog.Close>
          </div>
          <Dialog.Description className="sr-only">
            {t(
              '管理 OddsFlock 测试网钱包登录与连接。',
              'Manage your OddsFlock testnet wallet connection and sign-in.',
            )}
          </Dialog.Description>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
