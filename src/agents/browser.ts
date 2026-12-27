import { createAgentClient } from '../../packages/agent-client'
import { apiRoot } from './protocol'

/** Keep the SDK checks in place when a self-hosted Next app uses a path prefix. */
export function browserClient() {
  const origin = location.origin
  const prefix = process.env.NEXT_PUBLIC_BASE_PATH || ''
  return createAgentClient({
    origin,
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.origin !== origin || !url.pathname.startsWith(apiRoot)) throw Error('ORIGIN_MISMATCH')
      url.pathname = prefix + url.pathname
      return fetch(url, init)
    },
  })
}
