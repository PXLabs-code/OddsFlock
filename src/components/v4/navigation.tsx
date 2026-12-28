import { createContext, useContext, useSyncExternalStore, type ComponentProps } from 'react'
import type { Command, Snapshot, Period } from '@/v4/types'
import { language, periods, type Metric } from './format'

const tabs = ['board', 'portfolio', 'paper', 'studio'] as const
type Route = {
  ready: boolean
  tab: (typeof tabs)[number]
  agent: string
  creator: string
  metric: Metric
  scope: 'agents' | 'traders' | 'weekly' | 'fixed' | ''
  period: Period
  en: boolean
}
const subscribe = (notify: () => void) => {
  window.addEventListener('popstate', notify)
  window.addEventListener('oddsflock:v4', notify)
  return () => {
    window.removeEventListener('popstate', notify)
    window.removeEventListener('oddsflock:v4', notify)
  }
}
const query = () => window.location.search
// A server snapshot has no URL. Wait for the actual client route before any read.
const server = () => null
export function useRoute(): Route {
  const search = useSyncExternalStore<string | null>(subscribe, query, server)
  const q = new URLSearchParams(search ?? '')
  const scope = q.get('scope')
  return {
    ready: search !== null,
    tab: tabs.find((v) => v === q.get('tab')) ?? 'board',
    agent: q.get('agent') || '',
    creator: q.get('creator') || '',
    metric: q.get('metric') === 'roi' ? 'roi' : 'pnl',
    scope:
      scope === 'agents' || scope === 'traders' || scope === 'weekly' || scope === 'fixed' ? scope : '',
    period: periods.find((v) => v === q.get('period')) ?? 'week',
    en: q.get('lang') === 'en',
  }
}
function href({ tab, metric, period, agent, creator, en, scope }: Route) {
  const q = new URLSearchParams({ legacy: '1' })
  if (tab !== 'board') q.set('tab', tab)
  if (agent) q.set('agent', agent)
  if (creator) q.set('creator', creator)
  if (scope) q.set('scope', scope)
  if (metric !== 'pnl') q.set('metric', metric)
  if (period !== 'week') q.set('period', period)
  if (en) q.set('lang', 'en')
  return '?' + q
}
export function go(route: Route, update: Partial<Route>, replace = false) {
  const next = href({ ...route, ...update })
  if (next === '?' + window.location.search.slice(1)) return
  if (replace) window.history.replaceState({}, '', next)
  else window.history.pushState({}, '', next)
  window.dispatchEvent(new Event('oddsflock:v4'))
  if (!replace) window.scrollTo(0, 0)
}
type Desk = {
  route: Route
  t: ReturnType<typeof language>
  data: Snapshot
  busy: boolean
  blocked: boolean
  refresh: number
  feedback?: { error?: string }
  submit: (command: Command, success: string) => Promise<{ snapshot: Snapshot } | undefined>
}
export const DeskContext = createContext<Desk | null>(null)
export function useDesk() {
  const value = useContext(DeskContext)
  if (!value) throw Error('Missing registry context')
  return value
}
export function Link({
  to,
  ...props
}: { to: Partial<Route> } & Omit<ComponentProps<'a'>, 'href' | 'onClick'>) {
  const { route } = useDesk()
  const update = { tab: 'board', agent: '', creator: '', ...to } as Partial<Route>
  return (
    <a
      {...props}
      href={href({ ...route, ...update })}
      onClick={(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
        e.preventDefault()
        go(route, update)
      }}
    />
  )
}
