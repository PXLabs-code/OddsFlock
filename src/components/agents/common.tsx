'use client'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Check, Copy, X } from 'lucide-react'
import { operations, parseInput, isRecord, type Operation } from '@/agents/protocol'

export type PageProps = { en: boolean; origin: string }
export const pathPrefix = process.env.NEXT_PUBLIC_BASE_PATH || ''
export const language = (en: boolean) => (zh: string, english: string) => (en ? english : zh)
export function navigate(en: boolean, docs = false) {
  return pathPrefix + (en ? '/en/' : '/') + (docs ? 'docs/' : '')
}
const noSubscribe = () => () => {}
// Static HTML cannot handle edits. Enable controlled fields when React has
// attached handlers, independently of the network and wallet session.
export const useHydrated = () =>
  useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  )
export const useEndpoint = (origin: string) =>
  useSyncExternalStore(
    noSubscribe,
    () => window.location.origin + pathPrefix,
    () => origin,
  )

export function CopyValue({
  text,
  en,
  children,
  iconOnly = false,
  className = '',
  title,
}: {
  text: string
  en: boolean
  children?: React.ReactNode
  iconOnly?: boolean
  className?: string
  title?: string
}) {
  const [state, set] = useState<'done' | 'failed'>()
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const fallback = useRef<HTMLTextAreaElement>(null)
  useEffect(() => () => clearTimeout(timer.current), [])
  useEffect(() => {
    if (state === 'failed') fallback.current?.select()
  }, [state])
  const t = language(en)
  const label = state === 'done' ? t('已复制', 'Copied') : title || t('复制', 'Copy')
  return (
    <>
      <button
        type="button"
        className={'ax-copy ' + className}
        title={label}
        aria-label={iconOnly || !children || state === 'done' ? label : undefined}
        onClick={async () => {
          clearTimeout(timer.current)
          try {
            await navigator.clipboard.writeText(text)
            set('done')
            timer.current = setTimeout(() => set(undefined), 2000)
          } catch {
            set('failed')
          }
        }}
      >
        {state === 'done' ? <Check size={16} /> : <Copy size={16} />}
        {!iconOnly && children && state !== 'done' && <span className="sr-only">{label} </span>}
        <span aria-live="polite" className={iconOnly ? 'sr-only' : ''}>
          {state === 'done' ? label : children || label}
        </span>
      </button>
      {state === 'failed' && (
        <div className="ax-manual">
          <label>
            {t('请手动复制', 'Copy manually')}
            <textarea ref={fallback} readOnly value={text} />
          </label>
          <button className="ax-icon" aria-label={t('关闭', 'Close')} onClick={() => set(undefined)}>
            <X size={16} />
          </button>
        </div>
      )}
    </>
  )
}

export async function callTool(key: Operation, input: unknown, signal?: AbortSignal) {
  const op = operations.find((o) => o.key === key)!
  const args = parseInput(key, input)
  const url = new URL(pathPrefix + op.path, location.origin)
  if (op.method === 'GET') for (const [k, v] of Object.entries(args)) url.searchParams.set(k, String(v))
  const result = await fetch(url, {
    method: op.method,
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    signal,
    ...(op.method === 'POST'
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) }
      : {}),
  })
  if (!result.headers.get('content-type')?.includes('application/json')) throw Error('API_UNAVAILABLE')
  const data: unknown = await result.json()
  if (!result.ok || !isRecord(data))
    throw Error(
      isRecord(data) && isRecord(data.error) && typeof data.error.code === 'string'
        ? data.error.code
        : 'API_UNAVAILABLE',
    )
  return data
}

export function Code({ text }: { text: string }) {
  // Tokenize the small snippets as React text. Never interpret remote strings as markup.
  return (
    <code>
      {text
        .split(
          /("(?:[^"\\]|\\.)*"?|'[^']*'|\b(?:const|await|import|from|curl|true|false|return|export)\b|\b\d+\b|#[^\n]*)/g,
        )
        .map((token, i) => {
          const cls =
            token.startsWith('"') || token.startsWith("'")
              ? 'string'
              : /^#/.test(token)
                ? 'comment'
                : /^\d/.test(token)
                  ? 'number'
                  : 'word'
          return i % 2 ? (
            <span key={i} className={'ax-token-' + cls}>
              {token}
            </span>
          ) : (
            token
          )
        })}
    </code>
  )
}
