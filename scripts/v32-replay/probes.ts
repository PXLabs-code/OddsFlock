import assert from 'node:assert/strict'
import { BaseError, ContractFunctionRevertedError, getContract, type Address } from 'viem'
import { abi } from '../../src/v3/contract'
import type { LocalClient } from '../../tests/v3-harness/anvil'
import { genesis } from '../v31-replay/plan'

export const negatives = [
  'AlreadyFunded',
  'InsufficientAllowance',
  'InsufficientShares',
  'PriceLimit',
  'InvalidShares',
  'OrderExpired',
  'DeadlineTooLong',
  'ResolutionUnavailable',
  'NotResolved',
  'InvalidNonce',
  'TradingClosed',
  'AlreadyResolved',
  'AlreadyClaimed',
] as const
export function probes(client: LocalClient, address: Address, owner: Address, other: Address) {
  const x = getContract({ abi, client, address })
  const account = { account: owner }
  const rejected: string[] = []
  const reject = async (error: (typeof negatives)[number], simulate: Promise<unknown>) => {
    await assert.rejects(
      simulate,
      (e: unknown) => {
        if (!(e instanceof BaseError)) return false
        const revert = e.walk((x) => x instanceof ContractFunctionRevertedError)
        return revert instanceof ContractFunctionRevertedError && revert.data?.errorName === error
      },
      'Expected ' + error + ' from simulated call',
    )
    rejected.push(error)
  }
  const deadline = async () => (await client.getBlock()).timestamp + 60n
  return {
    rejected,
    async before() {
      const t = await deadline()
      await reject('AlreadyFunded', x.simulate.faucet(account))
      await reject(
        'InsufficientAllowance',
        x.simulate.transferFrom([owner, other, 1n], { account: other }),
      )
      await reject('InsufficientShares', x.simulate.sell([1n, true, 1n, 1n, t, 0n], account))
      await reject('PriceLimit', x.simulate.buy([1n, true, 10n, 1n, t, 0n], account))
      await reject('InvalidShares', x.simulate.buy([1n, true, 10001n, 1n, t, 0n], account))
      await reject('OrderExpired', x.simulate.buy([1n, true, 1n, 1n, BigInt(genesis), 0n], account))
      await reject('DeadlineTooLong', x.simulate.buy([1n, true, 1n, 1n, t + 120n, 0n], account))
      await reject('ResolutionUnavailable', x.simulate.settle([1n, '0x'], account))
      await reject('NotResolved', x.simulate.claim([1n], account))
    },
    async traded() {
      const t = await deadline()
      assert.equal(await x.read.nonces([owner]), 1n)
      await reject('InvalidNonce', x.simulate.buy([1n, true, 1n, 1_000_000n, t, 0n], account))
    },
    async atClose() {
      await reject(
        'TradingClosed',
        x.simulate.buy(
          [1n, true, 1n, 1_000_000n, await deadline(), await x.read.nonces([owner])],
          account,
        ),
      )
    },
    async after() {
      await reject('AlreadyResolved', x.simulate.settle([1n, '0x'], account))
      await reject('AlreadyClaimed', x.simulate.claim([1n], account))
      assert.deepEqual(rejected, negatives)
    },
  }
}
