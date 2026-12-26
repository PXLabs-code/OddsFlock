import { localRun, localOut, localAuth } from './local'
import type { Command, View } from '@domain/model'
import type { SupabaseClient } from '@supabase/supabase-js'

const url = process.env.NEXT_PUBLIC_SUPABASE_URL
const publishable = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
export const remote = Boolean(url || publishable)
let client: Promise<SupabaseClient> | undefined
function supabase() {
  if (!url || !publishable) throw new Error('network')
  return (client ??= import('@supabase/supabase-js').then(({ createClient }) =>
    createClient(url, publishable),
  ))
}
export async function authenticate(email: string, password: string, name?: string) {
  email = email.toLowerCase().trim()
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('invalid')
  if (password.length < 8) throw new Error('password')
  if (name !== undefined && !name.trim()) throw new Error('invalid')
  if (!remote) return localAuth(email, password, name?.trim())
  const { auth } = await supabase()
  const { data, error } =
    name === undefined
      ? await auth.signInWithPassword({ email, password })
      : await auth.signUp({ email, password, options: { data: { name } } })
  if (error) throw new Error(error.code === 'user_already_exists' ? 'exists' : 'login')
  if (!data.session) throw new Error('confirm')
}
export async function signOut() {
  if (!remote) return localOut()
  const { error } = await (await supabase()).auth.signOut({ scope: 'local' })
  if (error) throw new Error('network')
}
export async function run(cmd?: Command, expectedUser?: string): Promise<View & { guest: boolean }> {
  if (!remote) {
    const v = await localRun(cmd, expectedUser)
    return { ...v, guest: v.me.id === 'guest' }
  }
  const sb = await supabase()
  let session = (await sb.auth.getSession()).data.session
  if (!session) session = (await sb.auth.signInAnonymously()).data.session
  if (!session) throw new Error('network')
  if (expectedUser && session.user.id !== expectedUser) throw new Error('conflict')
  const { data, error } = await sb.functions.invoke('market', {
    body: { command: cmd, expectedUser: session.user.id },
  })
  if (error || !data) throw new Error('network')
  if (data.error) throw new Error(data.error)
  return { ...data, guest: Boolean(session.user.is_anonymous) }
}

// Boundaries for future integrations. No external quote can override a server fill.
export interface MarketDataProvider {
  snapshot(symbol: string): Promise<{ time: number; yesCents: number; volume: number }>
  subscribe(symbol: string, onQuote: (time: number, yesCents: number) => void): () => void
}
export interface WalletConnector {
  connect(): Promise<{ address: string; chainId: string }>
  signChallenge(nonce: string): Promise<string>
  disconnect(): Promise<void>
}
