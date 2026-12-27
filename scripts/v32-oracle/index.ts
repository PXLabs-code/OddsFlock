import { encodeAbiParameters, hashTypedData, isAddressEqual, parseSignature } from 'viem'
import { oracleProofAbi } from '../../src/v3/oracle'
import {
  assets,
  checked,
  fastMessage,
  observation,
  requireFast,
  verifyFastPrices,
  type FastScope,
  type FastObservation,
  type FastProof,
  type FastProofs,
  type FastPrices,
  type FastSigner,
} from './observation'
import { readBoth, type FeedOptions } from './source'

export {
  fastMessage,
  fixtureFastPrices,
  verifyFastPrices,
  type FastObservation,
  type FastScope,
  type FastSigner,
  type FastProof,
  type FastPrices,
  type FastProofs,
} from './observation'
export type { FeedOptions } from './source'

const live = new WeakSet<FastPrices>()
// An ephemeral public signing run lasts three rounds. Reserve the slot
// before awaiting the signer, even when the completion is ambiguous.
const issued = new Set<string>()

export async function fetchFastPrices(closesAt: number, options: FeedOptions = {}): Promise<FastPrices> {
  const rows = await readBoth(closesAt, options)
  for (const row of rows) {
    Object.freeze(row.pricesE8)
    Object.freeze(row)
  }
  Object.freeze(rows)
  live.add(rows)
  return rows
}

async function createProof(
  scope: FastScope,
  row: FastObservation,
  signer: FastSigner,
): Promise<FastProof> {
  const typed = fastMessage(scope, row)
  const digest = hashTypedData(typed)
  const { r, s, yParity } = parseSignature(await signer.signTypedData(typed))
  const proof = encodeAbiParameters(oracleProofAbi, [
    typed.message.coinbaseE8,
    typed.message.bitstampE8,
    typed.message.cryptoE8,
    r,
    s,
    yParity === 0 ? 27 : 28,
  ])
  return { ...row, proof, digest }
}

/** Live reports are signed only from a same-process, immutable dual-market read.
 * The evidence verifier is deliberately independent of this signing capability. */
export async function signFastPrices(
  input: FastScope,
  rows: FastPrices,
  signer: FastSigner,
): Promise<FastProofs> {
  const scope = checked(input)
  requireFast(isAddressEqual(scope.signer, signer.address), 'FAST_SIGNER_MISMATCH')
  requireFast(Array.isArray(rows) && rows.length === 2)
  if (scope.chainId === 84538453) {
    requireFast(live.has(rows), 'FAST_REAL_QUOTES_REQUIRED')
    const now = Math.floor(Date.now() / 1000)
    requireFast(
      now >= scope.closesAt + 90 &&
        now <= scope.closesAt + 210 &&
        rows.every((row) => row.fetchedAt <= now && now - row.fetchedAt <= 120),
      'FAST_SIGNING_WINDOW',
    )
  }
  const values = assets.map((asset, i) => observation(rows[i], asset, scope.closesAt))
  if (scope.chainId === 84538453) {
    const slot = [scope.chainId, scope.oracle, scope.market, scope.signer, scope.round]
      .join('/')
      .toLowerCase()
    requireFast(!issued.has(slot), 'FAST_ALREADY_SIGNED')
    issued.add(slot)
  }
  const proofs = await Promise.all(values.map((row) => createProof(scope, row, signer))).catch(() => {
    // Never include a signer's implementation or transport details in a public error.
    throw Error('FAST_SIGNING_FAILED')
  })
  return verifyFastPrices(scope, proofs)
}
