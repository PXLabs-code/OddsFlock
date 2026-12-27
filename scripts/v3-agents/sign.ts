import assert from 'node:assert/strict'
import {
  type Address,
  type Hex,
  type LocalAccount,
  decodeFunctionData,
  decodeFunctionResult,
  getAddress,
  keccak256,
} from 'viem'
import { verifyV3Intent } from '../../src/v3/intent'
import { abi, runtimeHash } from '../../src/v3/contract'
import type { V3Network } from '../../src/v3/config'
import type { V3Intent, V3Plan, V3Receipt } from '../../src/v3/types'
import { assertLocal, localClient, localChainId } from '../../tests/v3-harness/anvil'
import { callGas, maxGasPrice, post, validateEnvelope, type Entry } from '../../tests/v3-harness/envelope'
import { withinBudget, initialBudget, type Agent } from './strategies'
import type { Call } from './transport'

export type Execution = Entry & {
  action: V3Intent['action']
  marketId?: number
  amountMicro?: string
  result?: V3Receipt['result']
  shares?: string
  side?: V3Receipt['side']
  nonce?: string
}

/** Reconstruct a fixed selector and its exact parameters independently of the
 * service and SDK. The 31337-only signer has no arbitrary contract entry point. */
function approvedData(local: V3Intent, plan: V3Plan, data: Hex) {
  const decoded = decodeFunctionData({ abi, data })
  assert.equal(decoded.functionName, local.action)
  if ('side' in local) {
    assert.equal(local.limitMicro, local.expectedMicro)
    assert.equal(plan.simulationResult, local.expectedMicro)
    assert.deepEqual(decoded.args, [
      BigInt(local.marketId),
      local.side === 'YES',
      BigInt(local.shares),
      BigInt(local.limitMicro),
      BigInt(plan.deadline),
      BigInt(local.expectedNonce),
    ])
  } else if (local.action === 'settle') {
    assert.deepEqual(decoded.args, [BigInt(local.marketId), local.proof])
  } else if (local.action === 'claim') {
    assert.deepEqual(decoded.args, [BigInt(local.marketId)])
  } else {
    assert.equal(local.action, 'faucet')
    assert.equal(decoded.args, undefined)
  }
}

export async function controlledSigner(
  name: Agent,
  network: V3Network,
  account: LocalAccount,
  call: Call,
) {
  const { address } = network
  const from = account.address
  const client = localClient(network.rpc)
  await assertLocal(client)
  assert.equal(network.chainId, localChainId)
  assert.equal(network.runtimeHash, runtimeHash)
  let count = 0
  let budget = initialBudget()
  async function execute(intent: V3Intent): Promise<Execution> {
    // Lock the locally chosen conditions before consulting a remote plan.
    Object.freeze(intent)
    assert.equal(intent.from, from)
    const plan = await call('prepare', intent)
    const head = await client.getBlock()
    assert.equal(head.hash, plan.block.hash)
    assert.equal(plan.broadcast, false)
    const tx = verifyV3Intent(intent, plan, network, Number(head.timestamp))
    assert.equal(tx.to, address)
    assert.equal(tx.from, from)
    assert.equal(tx.chainId, localChainId)
    assert.equal(tx.value, '0x0')
    approvedData(intent, plan, tx.data)
    const request = { account: from, to: address, data: tx.data, value: 0n }
    const [code, preview, gas, nonce, tokenBalance, feeBalance] = await Promise.all([
      client.getCode({ address }),
      client.call(request),
      client.estimateGas(request),
      client.getTransactionCount({ address: from }),
      client.readContract({ address, abi, functionName: 'balanceOf', args: [from] }),
      client.getBalance({ address: from }),
    ])
    assert(code && keccak256(code) === runtimeHash)
    assert.equal(nonce, count)
    assert(preview.data)
    const credit = decodeFunctionResult({ abi, functionName: intent.action, data: preview.data })
    assert.equal(String(credit), plan.simulationResult)
    const authorizedGas = (gas * 125n + 99n) / 100n
    assert(authorizedGas > 0n && authorizedGas <= callGas)
    const feeCap = authorizedGas * maxGasPrice
    assert(feeBalance >= feeCap)
    const order = 'side' in intent ? intent : undefined
    withinBudget(name, budget, feeCap, order, credit)
    const raw = await account.signTransaction({
      chainId: localChainId,
      type: 'eip1559',
      value: 0n,
      nonce,
      to: address,
      data: tx.data,
      gas: authorizedGas,
      maxFeePerGas: maxGasPrice,
      maxPriorityFeePerGas: 1n,
    })
    assert.equal(validateEnvelope(raw, address, callGas), tx.data)
    // No automatic submission retry. A missing response aborts the local run.
    const { entry, receipt } = await post(client, raw, from)
    count++
    const fee = receipt.gasUsed * receipt.effectiveGasPrice
    assert(fee <= feeCap)
    budget = withinBudget(name, budget, fee, order, credit)
    const [r, chainTx, finalBalance] = await Promise.all([
      call('receipt', { hash: entry.hash }),
      client.getTransaction({ hash: entry.hash }),
      client.readContract({
        address,
        abi,
        functionName: 'balanceOf',
        args: [from],
        blockNumber: receipt.blockNumber,
      }),
    ])
    assert.equal(chainTx.input, tx.data)
    assert.equal(chainTx.value, 0n)
    assert.equal(getAddress(chainTx.to as Address), address)
    assert.equal(getAddress(chainTx.from), from)
    assert.equal(r.inclusion.hash, entry.blockHash)
    assert.equal(r.inclusion.height, String(entry.block))
    assert.equal(r.hash, entry.hash)
    assert.equal(r.status, 'confirmed')
    assert.equal(r.action, intent.action)
    assert.equal(r.inputHash, keccak256(tx.data))
    assert.equal(getAddress(r.from), from)
    assert.equal(r.gasPaidWei, String(fee))
    if ('marketId' in intent) assert.equal(r.marketId, intent.marketId)
    if (order) {
      assert.equal(r.side, order.side)
      assert.equal(r.shares, String(order.shares))
      assert.equal(r.nonce, order.expectedNonce)
    }
    if (intent.action === 'settle') {
      assert.equal(r.result, credit === 1n ? 'YES' : 'NO')
      assert.equal(tokenBalance, finalBalance)
    } else {
      assert.equal(r.amountMicro, String(credit))
      assert.equal(finalBalance, tokenBalance + (intent.action === 'buy' ? -credit : credit))
    }
    return {
      ...entry,
      action: intent.action,
      marketId: r.marketId,
      shares: r.shares,
      side: r.side,
      nonce: r.nonce,
      amountMicro: r.amountMicro,
      result: r.result,
    }
  }
  return {
    execute,
    report: () => ({
      count,
      gasWei: String(budget.gas),
      grossMicro: String(budget.gross),
      netBuyMicro: String(budget.exposure),
    }),
  }
}
