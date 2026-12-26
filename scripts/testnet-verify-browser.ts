// Keep the original JSON format for archived reports and command-line comparisons.
import { experiment, readProof } from '../src/web3/proof'
import { moderato } from '../src/web3/deployment'

async function main() {
  if (process.argv.length !== 2) throw new Error('No RPC overrides')
  const { contract, user } = experiment
  const result = await readProof()
  const steps = result.steps.map(({ step, hash, block, at, cashCents, yes }) => ({
    step,
    hash,
    block: String(block),
    at: new Date(at).toISOString(),
    cashCents: String(cashCents),
    yes: String(yes),
  }))
  console.log(
    JSON.stringify({ chainId: moderato.chain, contract, user, mode: 'read-only', steps }, null, 2),
  )
}

main().catch((error: unknown) => {
  console.error('Receipt verification failed', error instanceof Error ? error.message : 'Unknown error')
  process.exitCode = 1
})
