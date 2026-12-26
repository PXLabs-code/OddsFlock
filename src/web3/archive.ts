// Fixed public report for low-connectivity browsers. Never used to verify a remote result,
// populate a live wallet, authorize trading, or enable the live JSON download.
import archive from '../../docs/receipts.json'
import { experiment, type ProofStep } from './proof'
import { runtimeHash } from './contract'
import { moderato } from './deployment'

function readArchive() {
  if (
    archive.contract !== experiment.contract ||
    archive.account !== experiment.user ||
    archive.chainId !== moderato.chain ||
    archive.runtimeHash !== runtimeHash ||
    archive.steps.length !== experiment.steps.length ||
    !/^\d+$/.test(archive.height)
  )
    return
  let cash = 0n,
    lastBlock = 0n
  const steps: ProofStep[] = []
  for (const [i, entry] of experiment.steps.entries()) {
    const row = archive.steps[i]
    if (
      row.hash !== entry.hash ||
      row.step !== entry.step ||
      !Number.isSafeInteger(row.at) ||
      ![row.block, row.gas, row.yes, row.cashCents].every((v) => /^\d+$/.test(v)) ||
      !/^-?\d+$/.test(row.delta)
    )
      return
    cash += BigInt(row.delta)
    const block = BigInt(row.block)
    if (block <= lastBlock || block > BigInt(archive.height) || cash !== BigInt(row.cashCents)) return
    lastBlock = block
    steps.push({
      ...entry,
      block,
      at: row.at,
      gas: BigInt(row.gas),
      yes: BigInt(row.yes),
      cashCents: cash,
      delta: BigInt(row.delta),
    })
  }
  if (cash === 1002464n) return { height: BigInt(archive.height), steps }
}
export const archivedReport = readArchive()
