import { BaseError, ExecutionRevertedError, ContractFunctionRevertedError } from 'viem'

// Called only by the public non-broadcasting APIs. Discard a partial snapshot
// after a brief upstream error. A reverted execution is never retried.
export async function readSnapshot<T>(run: () => Promise<T>): Promise<T> {
  const started = Date.now()
  try {
    return await run()
  } catch (error) {
    if (
      !(error instanceof BaseError) ||
      Date.now() - started > 4500 ||
      error.walk((e) => e instanceof ExecutionRevertedError || e instanceof ContractFunctionRevertedError)
    )
      throw error
    await new Promise((resolve) => setTimeout(resolve, 320))
    return run()
  }
}
