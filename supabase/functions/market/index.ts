import { createClient } from 'npm:@supabase/supabase-js@2.121.0'
import { errors } from '../_shared/engine.ts'
import { transact } from '../_shared/transaction.ts'
const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
})
const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Cache-Control': 'no-store',
}
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers })
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405, headers })
  try {
    const jwt = req.headers.get('Authorization')?.replace(/^Bearer /, '')
    if (!jwt) return new Response('Unauthorized', { status: 401, headers })
    const {
      data: { user },
      error,
    } = await supabase.auth.getUser(jwt)
    if (error || !user) return new Response('Unauthorized', { status: 401, headers })
    const raw = await req.text()
    if (raw.length > 300000) return Response.json({ error: 'invalid' }, { headers })
    const { command, expectedUser } = JSON.parse(raw)
    if (user.id !== expectedUser) throw new Error('conflict')
    const actor = {
      id: user.id,
      name:
        typeof user.user_metadata.name === 'string'
          ? user.user_metadata.name
          : 'Nova-' + user.id.slice(0, 5),
      admin: user.app_metadata.role === 'admin' && !user.is_anonymous,
    }
    const data = await transact(
      {
        async read() {
          const r = await supabase.rpc('px_read')
          if (r.error) throw new Error('network')
          return r.data
        },
        async commit(expected, patch) {
          const r = await supabase.rpc('px_commit', { expected, patch })
          if (r.error) throw new Error('network')
          return r.data
        },
      },
      actor,
      command,
    )
    return Response.json(data, { headers })
  } catch (e) {
    const error = e instanceof Error && Object.hasOwn(errors, e.message) ? e.message : 'network'
    return Response.json({ error }, { headers })
  }
})
