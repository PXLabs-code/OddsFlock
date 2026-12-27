// Preloaded only into the dedicated test server. The entire browser suite,
// including the source adapter, can run with no outside network.
import { fixture } from './public-data.mjs'

const original = globalThis.fetch
const now = Math.floor(Date.now() / 1000)
const track = process.env.ODDSFLOCK_E2E_COUNTS === '1'
let recent = [],
  peak = 0,
  total = 0
if (track)
  process.on('exit', () => {
    console.error('Synthetic public reads', JSON.stringify({ total, peakPer10s: peak }))
  })
globalThis.fetch = async (request, init) => {
  const url = new URL(request instanceof Request ? request.url : request)
  if (url.origin === 'https://data-api.polymarket.com' && (init?.method ?? 'GET') === 'GET') {
    if (track) {
      const at = Date.now()
      recent = recent.filter((t) => t > at - 10000)
      recent.push(at)
      peak = Math.max(peak, recent.length)
      total++
    }
    return fixture(url, now)
  }
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]')
    return original(request, init)
  throw Error('No internet in OddsFlock browser tests')
}
