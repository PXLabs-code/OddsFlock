// Zero credentials. Read a public event, its oracle sources and a one-share order.
import assert from 'node:assert/strict'
import { createV3Client, publicV3 } from '../packages/agent-client/v3'
import { published } from '../src/agents/protocol'
import { formatUnits } from 'viem'

async function inspect() {
  assert.equal(process.argv.length, 2, 'This command takes no key or account.')
  const start = performance.now()
  const px = createV3Client()
  const book = await px.markets({ status: 'open' })
  const firstReadMs = Math.round(performance.now() - start)
  const m = book.markets.find((m) => m.closesAt > book.block.time + 180)
  if (!m) throw new Error('NO_OPEN_MARKET')
  const order = { marketId: m.marketId, action: 'buy', side: 'YES', shares: 1 } as const
  const [quote, report] = await Promise.all([px.quote(order), px.oracle({ marketId: m.marketId })])
  assert.equal(quote.chainId, 84538453)
  assert.equal(report.closesAt, m.closesAt)
  console.log(
    JSON.stringify(
      {
        service: published,
        mode: 'read-only · test assets',
        contract: publicV3.address,
        firstReadMs,
        elapsedMs: Math.round(performance.now() - start),
        observedBlock: quote.block.height,
        openMarkets: book.markets.length,
        question: m.question,
        order,
        pxUSDCCost: formatUnits(BigInt(quote.amountMicro), 6),
        tradingCloses: new Date(m.closesAt * 1000).toISOString(),
        reporter: report.signer,
        reportState: report.state,
        observationSources: report.sources.map((s) => s.name),
        broadcast: false,
      },
      null,
      2,
    ),
  )
}
inspect().catch((e) => {
  console.error(
    e instanceof Error && e.message === 'NO_OPEN_MARKET'
      ? 'No open market with at least 180 seconds left.'
      : 'Could not verify a live quote. Check RPC, network and service availability.',
  )
  process.exitCode = 1
})
