import type { Prepare } from '../agents/protocol'
import { UNIT, SEED } from './pricing'

/** Conservative projections at the user's limit. Only this call's execution gas
 * is included. L1 data fees, subsequent redemption and wallet fee overrides can differ. */
export function feeProjection(intent: Prepare, simulated: bigint, gasWei: bigint) {
  const sent =
    intent.action === 'buy' ? BigInt(intent.limitWei) : intent.action === 'openRound' ? SEED : 0n
  const paid = sent + gasWei
  const proceeds =
    intent.action === 'sell'
      ? BigInt(intent.limitWei)
      : intent.action === 'claim' || intent.action === 'claimLiquidity'
        ? simulated
        : null
  return {
    executionFeeWei: String(gasWei),
    valuePlusFeeWei: String(paid),
    winNetBeforeClaimWei: intent.action === 'buy' ? String(BigInt(intent.shares) * UNIT - paid) : null,
    lossNetWei: intent.action === 'buy' ? String(-paid) : null,
    proceedsAfterFeeWei: proceeds === null ? null : String(proceeds - gasWei),
  }
}

export function executionEstimate(intent: Prepare, simulated: bigint, gas: bigint, gasPrice: bigint) {
  return {
    gasUnits: String(gas),
    gasPriceWei: String(gasPrice),
    ...feeProjection(intent, simulated, gas * gasPrice),
  }
}
