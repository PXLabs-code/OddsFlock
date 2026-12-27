import {
  decodeAbiParameters,
  encodeAbiParameters,
  hashTypedData,
  isAddress,
  isAddressEqual,
  isHex,
  recoverTypedDataAddress,
  stringToHex,
  zeroAddress,
  type Address,
  type Hex,
  type LocalAccount,
} from 'viem'
import { oracleProofAbi, parseObservation } from '../../src/v3/oracle'

export type FastScope = {
  chainId: 84538453 | 31337
  oracle: Address
  market: Address
  signer: Address
  round: number
  closesAt: number
}

export type FastObservation = {
  asset: 'BTC' | 'ETH'
  closesAt: number
  observedAt: number
  pricesE8: [string, string, string]
  priceE8: string
  fetchedAt: number
}

export type FastProof = FastObservation & { proof: Hex; digest: Hex }
export type FastPrices = [FastObservation, FastObservation]
export type FastProofs = [FastProof, FastProof]
export const assets = Object.freeze(['BTC', 'ETH'] as const)

export function requireFast(ok: unknown, code = 'INVALID_FAST_ORACLE'): asserts ok {
  if (!ok) throw Error(code)
}

export function cutoff(closesAt: number) {
  requireFast(
    Number.isSafeInteger(closesAt) && closesAt > 0 && closesAt < 253402300000 && closesAt % 60 === 0,
    'INVALID_FAST_CUTOFF',
  )
}

export function checked(scope: FastScope): FastScope {
  const { chainId, oracle, market, signer, round, closesAt } = scope
  cutoff(closesAt)
  requireFast(chainId === 31337 || chainId === 84538453)
  requireFast(Number.isSafeInteger(round) && round >= 1 && round <= 3)
  const ids = [oracle, market, signer]
  requireFast(
    ids.every((a) => isAddress(a) && a !== zeroAddress) &&
      new Set(ids.map((a) => a.toLowerCase())).size === 3,
  )
  return { chainId, oracle, market, signer, round, closesAt }
}

export function observation(value: FastObservation, asset: 'BTC' | 'ETH', at: number): FastObservation {
  cutoff(at)
  requireFast(value && value.closesAt === at && value.asset === asset && assets.includes(asset))
  const { closesAt, observedAt, pricesE8, priceE8 } = parseObservation(value)
  requireFast(pricesE8.every((p) => BigInt(p) >= 10_000n))
  const { fetchedAt } = value
  requireFast(Number.isSafeInteger(fetchedAt) && fetchedAt >= observedAt + 30 && fetchedAt < 253402300800)
  return { asset, closesAt, observedAt, pricesE8, priceE8, fetchedAt }
}

export function fixtureFastPrices(
  closesAt: number,
  medians: readonly [string | bigint, string | bigint],
): FastPrices {
  cutoff(closesAt)
  const row = (i: 0 | 1) => {
    const p = String(medians[i])
    return observation(
      {
        asset: assets[i],
        closesAt,
        observedAt: closesAt + 60,
        pricesE8: [p, p, p],
        priceE8: p,
        fetchedAt: closesAt + 90,
      },
      assets[i],
      closesAt,
    )
  }
  return [row(0), row(1)]
}

export function fastMessage(scope: FastScope, value: FastObservation) {
  const { oracle, market, round, closesAt, chainId } = checked(scope)
  const o = observation(value, value.asset, closesAt)
  return {
    domain: { name: 'PredictX Fast Oracle', version: '3.2', chainId, verifyingContract: oracle },
    primaryType: 'FastObservation',
    types: {
      FastObservation: [
        { name: 'market', type: 'address' },
        { name: 'round', type: 'uint256' },
        { name: 'asset', type: 'bytes32' },
        { name: 'closesAt', type: 'uint256' },
        { name: 'observedAt', type: 'uint256' },
        { name: 'coinbaseE8', type: 'uint256' },
        { name: 'bitstampE8', type: 'uint256' },
        { name: 'cryptoE8', type: 'uint256' },
      ],
    },
    message: {
      market,
      round: BigInt(round),
      asset: stringToHex(o.asset, { size: 32 }),
      closesAt: BigInt(closesAt),
      observedAt: BigInt(o.observedAt),
      coinbaseE8: BigInt(o.pricesE8[0]),
      bitstampE8: BigInt(o.pricesE8[1]),
      cryptoE8: BigInt(o.pricesE8[2]),
    },
  } as const
}

export async function verifyFastPrices(
  input: FastScope,
  rows: readonly FastProof[],
): Promise<FastProofs> {
  const scope = checked(input)
  requireFast(Array.isArray(rows) && rows.length === 2)
  const one = async (i: 0 | 1) => {
    const value = rows[i]
    const row = observation(value, assets[i], scope.closesAt)
    const { proof, digest } = value
    requireFast(isHex(proof, { strict: true }) && proof.length === 386)
    const decoded = decodeAbiParameters(oracleProofAbi, proof)
    const [a, b, c, r, s, v] = decoded
    requireFast(
      encodeAbiParameters(oracleProofAbi, decoded) === proof &&
        (v === 27 || v === 28) &&
        BigInt(s) > 0n &&
        BigInt(s) <= 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n,
    )
    requireFast([a, b, c].every((p, idx) => String(p) === row.pricesE8[idx]))
    const typed = fastMessage(scope, row)
    requireFast(hashTypedData(typed) === digest)
    const signer = await recoverTypedDataAddress({
      ...typed,
      signature: { r, s, yParity: v === 27 ? 0 : 1 },
    })
    requireFast(isAddressEqual(signer, scope.signer), 'FAST_SIGNER_MISMATCH')
    return { ...row, proof, digest }
  }
  const pair = await Promise.all([one(0), one(1)])
  // fetchedAt is local retrieval metadata, not signed oracle time.
  requireFast(pair[0].fetchedAt === pair[1].fetchedAt && pair[0].fetchedAt <= scope.closesAt + 210)
  return pair
}

export type FastSigner = Pick<LocalAccount, 'address' | 'signTypedData'>
