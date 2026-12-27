// Preloaded only into the dedicated test server. The entire browser suite,
// including the source adapter, can run with no outside network.
import { fixture } from './public-data.mjs'

const original = globalThis.fetch
const now = Math.floor(Date.now() / 1000)
globalThis.fetch = async (request, init) => {
  const url = new URL(request instanceof Request ? request.url : request)
  if (url.origin === 'https://data-api.polymarket.com' && (init?.method ?? 'GET') === 'GET') {
    return fixture(url, now)
  }
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]')
    return original(request, init)
  throw Error('No internet in OddsFlock browser tests')
}
