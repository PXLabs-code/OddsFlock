// Rehearse the fixed public script using the same terms and ephemeral 31337
// transactions. No external chain endpoint or user account is ever selected.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { encodeDeployData, encodeFunctionData, getAddress, keccak256, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { spawnChain, assertLocal } from '../v3-harness/anvil'
import { oracleClose, oracleOpen } from '../v3-oracle-fixture'
import { abi, oracleAbi, oracleRuntimeHash } from '../../src/v3/contract'
import { bytecode, oracleBytecode } from '../../scripts/v3-bytecode'
import { signObservation } from '../../src/v3/oracle-sign'
import { definition } from '../../src/v31/contracts/calls'
import { view, priorState, checkLedger, refusal } from '../../scripts/v31-wallet-drill/check'
import {
  marketSeries,
  mode,
  launchFlag,
  metadata,
  id,
  cutoff,
  firstCheck,
  stopAt,
  parties,
  request,
  accountNonce,
  operations,
  usesAgent,
  trade,
  checksFor,
  ledger,
  type Step,
} from '../../scripts/v31-wallet-drill/policy'

const random = () => privateKeyToAccount(generatePrivateKey())
test('wallet drill exposes exactly one fixed interactive action and read-only review', () => {
  assert.equal(mode([]), 'read')
  assert.equal(mode(['--verify']), 'verify')
  assert.equal(mode([launchFlag]), 'write')
  for (const args of [
    [launchFlag, '--verify'],
    ['--rpc'],
    [launchFlag, '--to', '0x'],
    ['--send'],
    ['--key'],
  ])
    assert.throws(() => mode(args))
  assert.equal(marketSeries().catalogue.length, 25)
  assert.equal(metadata.marketId, 3)
  assert.equal(new Date(firstCheck * 1000).toISOString(), '2026-12-27T10:11:00.000Z')
  assert.equal(new Date(stopAt * 1000).toISOString(), '2026-12-27T12:00:00.000Z')
  const accounts = parties(random().address, random().address, random().address)
  assert.throws(() => parties(accounts.owner, accounts.owner, accounts.replacement))
  assert.throws(() => request('buy', accounts, '4800001'))
  assert.throws(() => request('sell', accounts, '1199999'))
  assert.throws(() => request('withdraw', accounts, '0'))
  assert.throws(() => request('buy', accounts, '01'))
})
for (const result of ['YES', 'NO'] as const)
  test(
    'local wallet rehearsal with ' + result + ' resolution, denials, escrow, recovery and audit',
    async (t) => {
      const chain = await spawnChain(cutoff - 3600)
      t.after(() => chain.stop())
      const { client } = chain
      await assertLocal(client)
      const owner = random(),
        agent = random(),
        builder = random(),
        key = generatePrivateKey(),
        signer = privateKeyToAccount(key).address
      const who = parties(owner.address, agent.address, random().address)
      for (const account of [owner, agent, builder]) await chain.fund(account.address)
      async function send(account: typeof owner, data: Hex, to?: Address) {
        assert.equal(client.chain.id, 31337)
        const nonce = await client.getTransactionCount({ address: account.address })
        const serializedTransaction = await account.signTransaction({
          chainId: 31337,
          type: 'eip1559',
          nonce,
          gas: 6000000n,
          maxFeePerGas: 2000000000n,
          maxPriorityFeePerGas: 1000000n,
          to,
          value: 0n,
          data,
        })
        const hash = await client.sendRawTransaction({ serializedTransaction })
        const r = await client.waitForTransactionReceipt({ hash, timeout: 6000, checkReplacement: false })
        assert.equal(r.status, 'success')
        return { r, nonce }
      }
      const init = await send(
        builder,
        encodeDeployData({ abi: oracleAbi, bytecode: oracleBytecode, args: [signer] }),
      )
      const oracle = getAddress(init.r.contractAddress!)
      const { catalogue, net: source } = marketSeries()
      const rows = catalogue.map((row) => definition('BTC', BigInt(row.targetE8), BigInt(row.closesAt)))
      const deployed = await send(
        builder,
        encodeDeployData({ abi, bytecode, args: [oracle, oracleRuntimeHash, rows] }),
      )
      const address = getAddress(deployed.r.contractAddress!)
      const net = {
        ...source,
        chainId: 31337 as const,
        rpc: chain.rpc,
        oracle,
        signer,
        address,
        block: deployed.r.blockNumber,
      }
      const ctx = view(net, client)
      const { sdk } = ctx
      const steps: Step[] = []
      for (const op of operations) {
        if (op === 'claim') {
          const pos = await sdk.read(who.wallet)
          assert.equal(pos.policy, null)
          assert.equal(pos.positions[id - 1].yes, '5')
          assert.equal(pos.positions[id - 1].claimed, false)
          await chain.advance(firstCheck)
          const example = (result === 'YES' ? oracleOpen : oracleClose)[0]
          const proof = await signObservation(
            { chainId: 31337, oracle, signer },
            { ...example, closesAt: cutoff, observedAt: cutoff + 60 },
            key,
          )
          await send(
            builder,
            encodeFunctionData({ abi, functionName: 'settle', args: [BigInt(id), proof] }),
            address,
          )
        }
        const total =
          op === 'buy' || op === 'sell'
            ? (await sdk.quote(trade(op))).amountMicro
            : op === 'withdraw'
              ? ledger(steps).walletMicro
              : undefined
        const intent = request(op, who, total)
        const plan = await sdk.prepare(intent)
        priorState(who, steps, plan.state)
        const tx = await sdk.preflight(intent, plan)
        assert(tx.value === '0x0' && tx.chainId === 31337)
        const account = usesAgent(op) ? agent : owner
        assert.equal(tx.from, account.address)
        assert.equal(tx.to, op === 'deploy' ? undefined : who.wallet)
        const { r, nonce } = await send(account, tx.data, tx.to)
        assert.equal(nonce, accountNonce(op))
        await client.mine({ blocks: 2 })
        const receipt = await sdk.receipt(intent, plan, r.transactionHash)
        assert.equal(receipt.status, 'confirmed')
        assert.equal(receipt.wallet, who.wallet)
        assert.equal(receipt.confirmations, '3')
        const record = {
          kind: op,
          hash: r.transactionHash,
          from: tx.from,
          to: tx.to ?? null,
          created: op === 'deploy' ? who.wallet : null,
          block: String(r.blockNumber),
          blockHash: r.blockHash,
          nonce,
          gasUsed: String(r.gasUsed),
          gasPrice: String(r.effectiveGasPrice),
          inputHash: keccak256(tx.data),
          time: receipt.inclusion.time,
        }
        const step: Step = { intent, plan, receipt, record, checks: [] }
        for (const key of checksFor(op)) step.checks.push(await refusal(ctx, who, record, key, true))
        steps.push(step)
        await checkLedger(ctx, who, steps)
      }
      const booked = ledger(steps)
      assert.equal(booked.payoutMicro, result === 'YES' ? '5000000' : '0')
      assert.equal(booked.walletMicro, '0')
      assert.equal(booked.openCostMicro, '0')
      assert.equal(booked.unclaimedShares, 0)
      assert.equal(BigInt(booked.withdrawnMicro), 10000000000n + BigInt(booked.netMicro!))
      assert.equal(steps.flatMap((s) => s.checks).length, 3)
      for (const step of steps) {
        for (const check of step.checks)
          assert.deepEqual(await refusal(ctx, who, step.record, check.test, false), check)
        const fresh = await sdk.receipt(step.intent, step.plan, step.record.hash)
        assert.deepEqual({ ...fresh, confirmations: '3' }, step.receipt)
      }
      const corrupted = structuredClone(steps)
      corrupted.at(-1)!.receipt.amountMicro = '1'
      assert.throws(() => ledger(corrupted))
    },
  )
