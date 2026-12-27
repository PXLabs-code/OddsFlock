'use client'

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'

type Preview = { series: string; market: number; side: 'YES' | 'NO'; buy: boolean; qty: string }

// Only a test quote can cross a language change. The fragment stays in the
// browser, separate from HTTP parameters, wallet sessions and signing drafts.
export function quoteFragment({ series, market, side, buy, qty }: Preview) {
  const hash = '#quote=' + [series, market, side, buy ? 'buy' : 'sell', qty].join('.')
  return parseQuote(hash, series) ? hash : ''
}

export function parseQuote(hash: string, series: string) {
  const match =
    /^#quote=([a-z][a-z0-9-]{1,31})\.([1-9]\d{0,9})\.(YES|NO)\.(buy|sell)\.([1-9]\d{0,3}|10000)$/.exec(
      hash,
    )
  if (!match || match[1] !== series || Number(match[2]) > 2147483647) return
  return { market: Number(match[2]), no: match[3] === 'NO', sell: match[4] === 'sell', qty: match[5] }
}

export const LanguagePreview = createContext<RefObject<string> | null>(null)
export function QuoteLanguage({ children }: { children: ReactNode }) {
  const ref = useRef('')
  return <LanguagePreview.Provider value={ref}>{children}</LanguagePreview.Provider>
}

export function useQuoteLink(preview?: Preview, restoredTicket?: string) {
  const ref = useContext(LanguagePreview)
  const hash = preview ? quoteFragment(preview) : ''
  useLayoutEffect(() => {
    if (!ref) return
    ref.current = hash
    return () => {
      ref.current = ''
    }
  }, [hash, ref])
  useEffect(() => {
    if (!restoredTicket || window.innerWidth > 850) return
    const frame = requestAnimationFrame(() =>
      document.getElementById(restoredTicket)?.scrollIntoView({ block: 'start', behavior: 'instant' }),
    )
    return () => cancelAnimationFrame(frame)
  }, [restoredTicket])
}

export function useQuoteFromLink(series: string, readOnly: boolean) {
  const [hash, setHash] = useState('')
  useEffect(() => {
    if (!readOnly) return
    const sync = () => {
      const next = window.location.hash
      // In-page links like #connect-agent must not reset the ticket.
      if (!next || next.startsWith('#quote=')) setHash(next)
    }
    const timer = setTimeout(sync, 0)
    window.addEventListener('popstate', sync)
    window.addEventListener('px:v3:selection', sync)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('popstate', sync)
      window.removeEventListener('px:v3:selection', sync)
    }
  }, [readOnly])
  return readOnly ? parseQuote(hash, series) : undefined
}
