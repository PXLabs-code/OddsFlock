// Preloaded only into the dedicated test server. The entire browser suite,
// including the source adapter, can run with no outside network.
import { fixture, wallet } from './public-data.mjs'

process.env.ODDSFLOCK_ALERT_CODES = 't'.repeat(40)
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
    return fixture(url, now, Math.floor(Date.now() / 1000))
  }
  if (url.origin === 'https://gamma-api.polymarket.com')
    return Response.json([
      {
        events: [{ slug: 'weather' }],
        slug: 'coastal-wind',
        clobTokenIds: '["1","2"]',
        outcomePrices: '["1","0"]',
        closed: true,
        umaResolutionStatus: 'resolved',
      },
    ])
  if (url.origin === 'https://predict.olas.network')
    return Response.json({
      window: url.searchParams.get('window'),
      agentType: 'polystrat',
      rankBy: 'pnl',
      updatedAt: new Date(now * 1000).toISOString(),
      totalRanked: 1,
      agents: [
        {
          address: wallet(8),
          name: 'Zephyr',
          rank: 1,
          trades: 4,
          volume: 8,
          pnl: 3.2,
          accuracy: 0.75,
          roi: 0.5,
        },
      ],
    })
  if (url.origin === 'https://subgraph.autonolas.tech' && init?.method === 'POST') {
    const { variables } = JSON.parse(init.body)
    if (variables.a !== wallet(8)) throw Error('unexpected bettor')
    const hash = '0x' + 'a'.repeat(64)
    return Response.json({
      data: {
        bets: Array.from({ length: 4 }, (_, i) => ({
          bettorId: wallet(8),
          transactionHash: hash,
          id: hash + '_' + i,
          questionId: hash,
          amount: '2000000',
          shares: '4000000',
          outcomeIndex: '1',
          isBuy: true,
          blockTimestamp: String(now - 100 - i),
          question: { metadata: { title: 'Sea temperature?' }, resolution: { winningIndex: '1' } },
        })),
      },
    })
  }
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]')
    return original(request, init)
  throw Error('No internet in OddsFlock browser tests')
}
