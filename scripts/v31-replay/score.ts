import assert from 'node:assert/strict'
import type {
  ReplayAgent,
  ReplayBoard,
  ReplayDetails,
  ReplayMarket,
  ReplayPrediction,
} from '../../src/v31/replay/types'
import type { Header } from './archive'
import { profile } from './policy'
import { groupCount, seed } from './plan'

/** Round once after summing, ties away from zero. Never route token balances
 * through floating-point arithmetic. A YES probability in bps, squared,
 * already has the required 1e8 scale for a binary Brier score. */
export function rounded(n: bigint, d: bigint): number {
  assert(d > 0n)
  const x = (2n * (n < 0n ? -n : n) + d) / (2n * d)
  assert(x <= Number.MAX_SAFE_INTEGER)
  return Number(n < 0n ? -x : x)
}
export function stats(markets: ReplayMarket[], rows: ReplayPrediction[], capital: bigint) {
  assert(capital > 0n && rows.length > 0 && rows.length === markets.length)
  const curveMicro = ['0']
  let profit = 0n,
    peak = capital,
    loss = 0n,
    maxDrawdownBps = 0,
    wins = 0
  for (const [j, r] of rows.entries()) {
    const m = markets[j]
    assert(
      r.index === j && m.index === j && Number.isInteger(r.yesBps) && r.yesBps >= 0 && r.yesBps <= 10000,
    )
    assert.equal(r.side, r.yesBps >= 5000 ? 'YES' : 'NO')
    if (r.side === m.result) wins++
    const error = BigInt(r.yesBps) - (m.result === 'YES' ? 10000n : 0n)
    loss += error * error
    profit += BigInt(r.profitMicro)
    const equity = capital + profit
    assert(equity >= 0n)
    if (equity > peak) peak = equity
    maxDrawdownBps = Math.max(maxDrawdownBps, rounded((peak - equity) * 10_000n, peak))
    curveMicro.push(String(profit))
  }
  const samples = markets.length
  return {
    samples,
    wins,
    winRateBps: rounded(10_000n * BigInt(wins), BigInt(samples)),
    brierE8: rounded(loss, BigInt(samples)),
    profitMicro: String(profit),
    returnBps: rounded(10_000n * profit, capital),
    maxDrawdownBps,
    curveMicro,
  }
}
export type ScoreInput = { predictions: ReplayPrediction[]; volume: bigint; balance: bigint }
export function leaderboard(h: Header, markets: ReplayMarket[], traders: ScoreInput[], sha256: string) {
  const initial = BigInt(groupCount) * seed
  const details: ReplayDetails = {}
  const agents: ReplayAgent[] = traders.map(({ predictions, volume, balance }, i) => {
    const { id, name, family } = profile(i)
    const { curveMicro, ...score } = stats(markets, predictions, initial)
    assert.equal(BigInt(score.profitMicro), balance - initial)
    details[id] = { predictions, curveMicro }
    return {
      ...score,
      id,
      name,
      family,
      rank: 0,
      address: h.wallets[i],
      volumeMicro: String(volume),
      trades: predictions.length * 2,
    }
  })
  agents.sort(
    (a, b) =>
      a.brierE8 - b.brierE8 ||
      Number(BigInt(b.profitMicro) - BigInt(a.profitMicro)) ||
      a.id.localeCompare(b.id),
  )
  for (const [i, a] of agents.entries()) a.rank = i + 1
  const n = markets.length * agents.length
  const trades = n * 2
  const deployments = groupCount + 1
  const faucets = groupCount * agents.length
  const board: ReplayBoard = {
    agents,
    markets,
    summary: {
      scope: 'internal',
      chainId: 31337,
      createdAt: h.createdAt,
      elapsedMs: h.elapsedMs,
      wallets: agents.length,
      markets: markets.length,
      observations: new Set(markets.map((m) => m.proofHash)).size,
      buys: n,
      sells: n,
      trades,
      claims: n,
      settled: markets.length,
      faucets,
      deployments,
      signedTransactions: deployments + faucets + trades + markets.length + n,
      initialPerWalletMicro: String(initial),
      volumeMicro: String(traders.reduce((s, t) => s + t.volume, 0n)),
      collateralAfterClaimsMicro: '0',
      sha256,
    },
  }
  return { board, details }
}
