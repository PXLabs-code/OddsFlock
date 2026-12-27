// Offline cross-language test vectors only. No wallet, signing, HTTP or RPC.
import assert from 'node:assert/strict'
import { getAddress, keccak256, zeroHash } from 'viem'
import { published } from '../../src/agents/protocol'
import { handleAgentRequest } from '../../src/agents/server'
import { afterTradeBps, curveQuote } from '../../src/eth/pricing'
import { identity } from '../../src/v3/config'
import { bps, encodeV3, marketQuestion, verifyV3Intent } from '../../src/v3/intent'
import { observedAt } from '../../src/v3/oracle'
import { dollar } from '../../src/v3/protocol'
import type { V3Book, V3Market, V3Plan, V3Quote } from '../../src/v3/types'
import { keeperSnapshot } from '../../src/v31/keeper/status'
import { seriesBook, seriesPath } from '../../src/v31/series/registry'

globalThis.fetch = async () => {
  throw Error('No network in Python wire tests')
}
async function response(path: string) {
  const r = await handleAgentRequest(new Request(published + path))
  assert.equal(r.status, 200, path)
  return r.json()
}
const addr = getAddress('0x1111111111111111111111111111111111111111')
const reserve = { yesReserve: 10_000n * dollar, noReserve: 10_031n * dollar }
const beforeYesBps = bps(reserve.yesReserve, reserve.noReserve)
const quantities = {
  yesReserveMicro: String(reserve.yesReserve),
  noReserveMicro: String(reserve.noReserve),
}
async function vector(s: (typeof seriesBook)[number]) {
  const { slug, net, catalogue } = s
  const now = Math.min(...catalogue.map((m) => m.closesAt)) - 600
  const head = {
    ...identity(net),
    block: { height: String(net.block + 11n), time: now, hash: keccak256('0x1234') },
  }
  const markets: V3Market[] = catalogue.map((term, i) => ({
    ...term,
    ...quantities,
    marketId: i + 1,
    yesBps: beforeYesBps,
    noBps: 10000 - beforeYesBps,
    result: null,
    status: 'open',
    priceE8: '0',
    observedAt: 0,
    proofHash: zeroHash,
    sourceMarketId: 0,
    collateralMicro: String(10_071n * dollar),
    volumeMicro: String(71n * dollar),
    candleEndsAt: observedAt(term.closesAt),
    submitBefore: term.closesAt + 86400,
    question: marketQuestion(term),
  }))
  const book: V3Book = {
    ...head,
    markets,
    count: markets.length,
    totalCollateralMicro: String(10_071n * dollar * BigInt(markets.length)),
  }
  const portfolio = {
    ...head,
    from: addr,
    nonce: '31',
    balanceMicro: '8900000000',
    gasBalanceWei: '1234567890000000',
    faucetClaimed: true,
    positions: [{ marketId: 1, yes: '50', no: '37', claimed: false, payoutMicro: '0' }],
  }
  const orders = []
  for (const action of ['buy', 'sell'] as const) {
    for (const side of ['YES', 'NO'] as const) {
      const yes = side === 'YES'
      const buy = action === 'buy'
      const amount = curveQuote(reserve, yes, buy, 17n, dollar)!
      const after = afterTradeBps(reserve, yes, buy, 17n, amount, dollar)
      const order = { marketId: 1, action, side, shares: 17 }
      const deadline = now + 90
      const quote: V3Quote = {
        ...head,
        ...quantities,
        ...order,
        deadline,
        beforeYesBps,
        afterYesBps: Number(after),
        closesAt: markets[0].closesAt,
        winningMicro: String(17n * dollar),
        amountMicro: String(amount),
      }
      const intent = {
        ...order,
        from: addr,
        expectedMicro: String(amount),
        limitMicro: String(amount),
        expectedNonce: portfolio.nonce,
      }
      const transaction = encodeV3(intent, deadline, net)
      const prepare: V3Plan = {
        ...head,
        quote,
        transaction,
        broadcast: false,
        inputHash: keccak256(transaction.data),
        simulationResult: String(amount),
        deadline,
        gasUnits: '100000',
        gasPriceWei: '10000',
        feeWei: '1000000000',
      }
      verifyV3Intent(intent, prepare, net, now)
      orders.push({ quote, intent, prepare })
    }
  }
  const contract = await response(seriesPath(slug) + 'contract/')
  return { slug, contract, status: { series: slug, ...keeperSnapshot(book) }, book, portfolio, orders }
}

async function main() {
  const root = '/api/v31/'
  const result = {
    discover: await response(root),
    series: await response(root + 'series/'),
    internal: await response(root + 'agents/?scope=internal'),
    strategy: await response(root + 'profile/?scope=internal&id=s01'),
    public: await response(root + 'agents/?scope=public'),
    activity: await response(root + 'activity/'),
    vectors: await Promise.all(seriesBook.map(vector)),
  }
  process.stdout.write(JSON.stringify(result))
}
void main()
