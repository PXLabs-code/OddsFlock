// Server and isolated tests only. Signs typed price records without accepting raw messages or transactions.
import { encodeAbiParameters, isAddressEqual, parseSignature, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { observationMessage, oracleProofAbi, type OracleDomain, type Observation } from './oracle'

/** Only call with verified, archived public candles for a market read from the pinned contract. */
export async function signObservation(
  domain: OracleDomain,
  observation: Observation,
  key: Hex,
): Promise<Hex> {
  const typed = observationMessage(domain, observation)
  let account: ReturnType<typeof privateKeyToAccount>
  try {
    account = privateKeyToAccount(key)
  } catch {
    throw new Error('ORACLE_SIGNER_MISMATCH')
  }
  if (!isAddressEqual(account.address, domain.signer)) throw new Error('ORACLE_SIGNER_MISMATCH')
  const { r, s, yParity } = parseSignature(await account.signTypedData(typed))
  const { coinbaseE8, bitstampE8, cryptoE8 } = typed.message
  return encodeAbiParameters(oracleProofAbi, [
    coinbaseE8,
    bitstampE8,
    cryptoE8,
    r,
    s,
    yParity === 0 ? 27 : 28,
  ])
}
