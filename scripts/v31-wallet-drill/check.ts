import assert from 'node:assert/strict'
import { BaseError, ContractFunctionRevertedError, zeroAddress, type PublicClient } from 'viem'
import {
  AgentError,
  createDelegateClient,
  type DelegateState,
  type V3Network,
  type V3Order,
} from '../../packages/agent-client/delegate'
import { abi } from '../../src/v3/contract'
import { walletAbi } from '../../src/v31/contracts'
import { assertNetwork } from '../../src/v3/config'
import { readClient } from '../../src/eth/rpc'
import { decodePolicy } from '../../src/v31/delegate/guards'
import {
  mandate,
  marketSeries,
  slug,
  id,
  denials,
  cutoff,
  ledger,
  type Step,
  type Parties,
  type Denial,
  type Refusal,
} from './policy'

type View = Pick<PublicClient, 'getChainId' | 'simulateContract'>
export function view(net: V3Network, evm: View) {
  assertNetwork(net)
  if (net.chainId === 84538453) assert.deepEqual(net, marketSeries().net)
  const sdk = net.chainId === 31337 ? createDelegateClient('local', net) : createDelegateClient(slug)
  return { sdk, net, evm, chain: readClient(undefined, net.rpc) }
}
type ViewContext = ReturnType<typeof view>
export async function refusal(
  ctx: ViewContext,
  who: Parties,
  record: Step['record'],
  test: Denial,
  live: boolean,
): Promise<Refusal> {
  const { net, evm, chain, sdk } = ctx
  const rule = denials[test]
  assert(record.kind === rule.after && (await evm.getChainId()) === net.chainId)
  const order: V3Order = { marketId: id, side: rule.side, shares: rule.shares, action: 'buy' }
  if (live) {
    const quote = await sdk.quote(order)
    const rejected = await sdk
      .prepare({
        ...order,
        from: who.agent,
        wallet: who.wallet,
        expectedNonce: rule.nonce,
        expectedMicro: quote.amountMicro,
        limitMicro: quote.amountMicro,
      })
      .then(
        () => null,
        (e: unknown) => (e instanceof AgentError ? e.code : null),
      )
    assert.equal(rejected, rule.code)
  }
  const blockNumber = BigInt(record.block)
  const at = await chain.getBlock({ blockNumber })
  assert(at.hash === record.blockHash && at.timestamp === BigInt(record.time))
  const args = [BigInt(id), rule.side === 'YES', true, BigInt(rule.shares)] as const
  const total = await chain.readContract({
    address: net.address,
    abi,
    blockNumber,
    functionName: 'quote',
    args,
  })
  const deadline = BigInt(record.time + 90)
  assert(deadline < BigInt(cutoff))
  const revert = await evm
    .simulateContract({
      address: who.wallet,
      abi: walletAbi,
      account: who.agent,
      blockNumber,
      functionName: 'trade',
      args: [...args, total, deadline, BigInt(rule.nonce)],
    })
    .then(
      () => null,
      (error: unknown) => {
        if (!(error instanceof BaseError)) return null
        const detail = error.walk((e) => e instanceof ContractFunctionRevertedError)
        return detail instanceof ContractFunctionRevertedError ? detail.data?.errorName : null
      },
    )
  assert.equal(revert, rule.error)
  return { test, block: record.block, amountMicro: String(total), sdkCode: rule.code, revert }
}

function expected(who: Parties, steps: Step[]) {
  const n = steps.length
  const policy = n >= 3 && n <= 6 ? mandate(n === 6 ? who.replacement : who.agent) : null
  return {
    policy,
    nonce: String([0, 0, 0, 1, 2, 3, 4, 5, 6, 6][n]),
    marketNonce: String(n < 4 ? 0 : n === 4 ? 1 : 2),
    faucetClaimed: n >= 2,
  }
}

export function priorState(who: Parties, steps: Step[], state?: DelegateState) {
  if (!steps.length) return assert.equal(state, undefined)
  assert(state && state.wallet === who.wallet && state.owner === who.owner)
  const booked = ledger(steps)
  const { policy, nonce, marketNonce, faucetClaimed } = expected(who, steps)
  assert.deepEqual(state.policy, policy)
  assert(
    state.nonce === nonce && state.marketNonce === marketNonce && state.faucetClaimed === faucetClaimed,
  )
  assert.equal(state.balanceMicro, booked.walletMicro)
  assert.equal(state.spentMicro, booked.spentMicro)
  assert.equal(state.dailySpentMicro, booked.spentMicro)
  assert.equal(state.riskMicro, booked.riskMicro)
  assert.equal(state.openCostMicro, booked.openCostMicro)
  assert.equal(state.lossMicro, booked.lossMicro)
  for (const pos of state.positions) {
    const chosen = pos.marketId === id
    assert(pos.no === '0' && pos.yes === String(chosen ? booked.yesShares : 0))
    assert.equal(pos.claimed, chosen && booked.claimed)
    assert.equal(pos.payoutMicro, chosen ? booked.payoutMicro : '0')
  }
}

// Compare the independently reconstructed ledger with the end-of-block account
// state. A later transfer to any of the accounts must not change this evidence.
export async function checkLedger(ctx: ViewContext, who: Parties, steps: Step[]) {
  if (!steps.length) return
  const { net, chain } = ctx
  const { wallet, owner, agent, replacement } = who
  const record = steps.at(-1)!.record,
    blockNumber = BigInt(record.block)
  const m = { address: net.address, abi, blockNumber },
    w = { address: wallet, abi: walletAbi, blockNumber }
  const booked = ledger(steps)
  const state = expected(who, steps)
  const [balances, nonce, count, funded, policy, open, loss, risk, spent, daily, cost, position] =
    await Promise.all([
      Promise.all(
        [wallet, owner, agent, replacement].map((account) =>
          chain.readContract({ ...m, functionName: 'balanceOf', args: [account] }),
        ),
      ),
      chain.readContract({ ...w, functionName: 'nonce' }),
      chain.readContract({ ...m, functionName: 'nonces', args: [wallet] }),
      chain.readContract({ ...m, functionName: 'faucetClaimed', args: [wallet] }),
      chain.readContract({ ...w, functionName: 'policy' }),
      chain.readContract({ ...w, functionName: 'openCostMicro' }),
      chain.readContract({ ...w, functionName: 'lossMicro' }),
      chain.readContract({ ...w, functionName: 'riskMicro' }),
      chain.readContract({ ...w, functionName: 'spentMicro' }),
      chain.readContract({ ...w, functionName: 'dailySpentMicro' }),
      chain.readContract({ ...w, functionName: 'costMicro', args: [BigInt(id), true] }),
      chain.readContract({ ...m, functionName: 'position', args: [BigInt(id), wallet] }),
    ])
  assert.deepEqual(balances.map(String), [booked.walletMicro, booked.withdrawnMicro, '0', '0'])
  assert.equal(String(nonce), state.nonce)
  assert.equal(String(count), state.marketNonce)
  assert.equal(funded, state.faucetClaimed)
  assert.deepEqual(decodePolicy(policy, marketSeries().catalogue.length), state.policy)
  if (!state.policy) assert.equal(policy.agent, zeroAddress)
  assert.equal(String(spent), booked.spentMicro)
  assert.equal(spent, daily)
  assert.equal(String(open), booked.openCostMicro)
  assert.equal(open, cost)
  assert.equal(String(loss), booked.lossMicro)
  assert.equal(String(risk), booked.riskMicro)
  assert.equal(String(position.yes), String(booked.yesShares))
  assert.equal(position.no, 0n)
  assert.equal(position.claimed, booked.claimed)
  assert.equal(String(position.payout), booked.payoutMicro)
  const b = await chain.getBlock({ blockNumber })
  assert.equal(b.hash, record.blockHash)
}
