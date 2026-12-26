// Manual, opt-in, end-to-end smoke test for our public test deployment.
// The signing bridge is scoped to this one origin and one fixed sequence. The
// private key stays in this process, is generated fresh, and is never exported.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium, expect } from '@playwright/test'
import {
  createPublicClient,
  createWalletClient,
  http,
  hexToString,
  decodeFunctionData,
  keccak256,
  getAddress,
  isHex,
  type Hex,
  type Address,
} from 'viem'
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'
import { tempoModerato } from 'viem/chains'
import { createSiweMessage, parseSiweMessage } from 'viem/siwe'
import { abi, bytecode, runtimeHash } from '../src/web3/contract'
import { moderato } from '../src/web3/deployment'
import { networks } from '../src/web3/networks'

const site = 'https://predictx-sim-26381.bubblymyrtle512.chatgpt.site'
const rpc = 'https://rpc.moderato.tempo.xyz'
const chain = tempoModerato
const title = 'PredictX QA · Will the deployer hold 65 YES shares at close?'
const rules =
  'Test only. YES if the deployer holds exactly 65 YES shares at the deadline, as recorded by position(1, owner()).'
const plan = ['deploy', 'faucet', 'createMarket', 'buy', 'sell', 'resolve', 'claim'] as const
type Input = { from: Address; chainId: Hex; data: Hex; value: Hex; to?: Address }
let phase = 'start'
async function main() {
  if (process.argv.length !== 3 || process.argv[2] !== '--isolated-moderato') {
    console.log('No RPC or wallet actions. See docs/testnet.md before opting into --isolated-moderato.')
    return
  }
  assert.equal(chain.id, 42431)
  assert.equal(chain.testnet, true)
  assert.equal(chain.rpcUrls.default.http[0], rpc)
  assert.equal(networks[42431].rpc, rpc)
  const transport = http(rpc, { timeout: 20000, retryCount: 0, fetchOptions: { redirect: 'error' } })
  const reader = createPublicClient({ chain, transport, cacheTime: 0 })
  assert.equal(await reader.getChainId(), 42431)
  const signer = privateKeyToAccount(generatePrivateKey())
  const writer = createWalletClient({ account: signer, chain, transport })
  const hashes: Hex[] = []
  let contract: Address | undefined,
    end = 0n,
    signatures = 0,
    submitting = false
  async function approve(tx: Input) {
    assert(!submitting)
    submitting = true
    try {
      const step = plan[hashes.length]
      assert(step && phase === step)
      assert.deepEqual(
        Object.keys(tx).sort(),
        step === 'deploy'
          ? ['chainId', 'data', 'from', 'value']
          : ['chainId', 'data', 'from', 'to', 'value'],
      )
      assert(tx.from === signer.address && tx.chainId === '0xa5bf' && tx.value === '0x0')
      assert.equal(await reader.getChainId(), 42431)
      if (step === 'deploy') {
        assert(tx.data === bytecode && !tx.to)
        const result = await reader.call({ account: signer.address, data: bytecode })
        assert(result.data && keccak256(result.data) === runtimeHash)
      } else {
        assert(contract && tx.to && getAddress(tx.to) === contract && contract !== moderato.address)
        const code = await reader.getCode({ address: contract })
        assert(code && keccak256(code) === runtimeHash)
        const decoded = decodeFunctionData({ abi, data: tx.data })
        assert.equal(decoded.functionName, step)
        const args = decoded.args || []
        if (step === 'faucet') assert.equal(args.length, 0)
        if (step === 'createMarket') assert.deepEqual(args, [title, rules, end, 6200n])
        if (step === 'buy' || step === 'sell') {
          const buy = step === 'buy',
            shares = buy ? 100n : 35n
          const expected = await reader.readContract({
            address: contract,
            abi,
            functionName: 'quote',
            args: [1n, true, buy, shares],
          })
          const limit = buy ? expected + expected / 200n : expected - expected / 200n
          assert.deepEqual(args, [1n, true, shares, limit, args[4], buy ? 0n : 1n])
          const head = await reader.getBlock()
          assert(
            typeof args[4] === 'bigint' &&
              args[4] > head.timestamp &&
              args[4] <= head.timestamp + 135n &&
              args[4] < end,
          )
        }
        if (step === 'resolve') {
          assert.deepEqual(args, [1n, true])
          const p = await reader.readContract({
            abi,
            address: contract,
            functionName: 'position',
            args: [1n, signer.address],
          })
          assert.equal(p.yes, 65n)
          assert((await reader.getBlock()).timestamp >= end)
        }
        if (step === 'claim') assert.deepEqual(args, [1n])
      }
      const fields = { account: signer.address, data: tx.data, ...(tx.to ? { to: tx.to } : {}) }
      const gas = await reader.estimateGas(fields)
      assert(gas > 0n && gas < 25000000n)
      const hash = await writer.sendTransaction({
        type: 'eip1559',
        account: signer,
        chain,
        data: tx.data,
        ...(tx.to ? { to: tx.to } : {}),
        value: 0n,
        gas: (gas * 12n) / 10n,
      })
      hashes.push(hash)
      console.log(JSON.stringify({ step, hash }))
      return hash
    } finally {
      submitting = false
    }
  }
  const b = await chromium.launch({
    headless: true,
    ...(existsSync('/usr/bin/chromium') ? { executablePath: '/usr/bin/chromium' } : {}),
  })
  try {
    const p = await b.newPage({
      locale: 'zh-CN',
      timezoneId: 'UTC',
      viewport: { width: 1440, height: 960 },
    })
    p.setDefaultTimeout(45000)
    p.on('response', (res) => {
      if (res.status() >= 400) console.log('HTTP', res.status(), new URL(res.url()).host)
    })
    p.on('pageerror', (err) => console.error('Page error', err.name))
    await p.exposeBinding('__qx', async ({ frame }, method: string, params: unknown[]) => {
      assert(frame === p.mainFrame() && new URL(frame.url()).origin === site)
      if (method === 'personal_sign') {
        assert(phase === 'login' && signatures++ === 0)
        assert(params.length === 2 && params[1] === signer.address && isHex(params[0]))
        const message = hexToString(params[0])
        const { nonce, issuedAt, expirationTime } = parseSiweMessage(message)
        assert(nonce && /^[a-zA-Z0-9]{8,128}$/.test(nonce) && issuedAt && expirationTime)
        assert.equal(expirationTime.getTime() - issuedAt.getTime(), 300000)
        assert(Math.abs(Date.now() - issuedAt.getTime()) < 300000)
        assert(
          message ===
            createSiweMessage({
              address: signer.address,
              domain: new URL(site).host,
              chainId: 42431,
              version: '1',
              uri: site + '/',
              nonce,
              issuedAt,
              expirationTime,
              statement: 'Sign in to PredictX for testnet use only. No transaction or token approval.',
            }),
        )
        return signer.signMessage({ message })
      }
      assert(method === 'eth_sendTransaction' && params.length === 1)
      return approve(params[0] as Input)
    })
    await p.addInitScript(
      ({ site, address }) => {
        if (window.top !== window || location.origin !== site) return
        const provider = {
          async request({ method, params }: { method: string; params: unknown[] }) {
            if (method === 'eth_chainId') return '0xa5bf'
            if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [address]
            const test = window as Window & {
              __qx?: (method: string, params: unknown[]) => Promise<string>
            }
            if (!test.__qx) throw Error('Missing test provider')
            return test.__qx(method, params)
          },
        }
        const info = {
          uuid: crypto.randomUUID(),
          name: 'PredictX QA',
          rdns: 'test.predictx.wallet',
          icon: '',
        }
        window.addEventListener('eip6963:requestProvider', () =>
          window.dispatchEvent(
            new CustomEvent('eip6963:announceProvider', { detail: { info, provider } }),
          ),
        )
      },
      { site, address: signer.address },
    )
    const button = (name: string) => p.getByRole('button', { name, exact: true })
    const dialog = p.getByRole('dialog')
    async function sign(step: (typeof plan)[number]) {
      assert(phase !== step && plan[hashes.length] === step)
      phase = step
      await button('在钱包中确认').click()
      await expect(dialog)
        .toBeHidden({ timeout: 60000 })
        .catch(async (err) => {
          console.log(
            'Wallet notice',
            (await dialog.locator('.wallet-error').allTextContents()).join(' ').slice(0, 90),
          )
          throw err
        })
      const hash = hashes.at(-1)
      assert(hash)
      const r = await reader.waitForTransactionReceipt({ hash, timeout: 60000, checkReplacement: false })
      assert.equal(r.status, 'success')
      assert.equal(getAddress(r.from), signer.address)
      if (step === 'deploy') {
        assert(r.contractAddress)
        contract = getAddress(r.contractAddress)
        assert.notEqual(contract, moderato.address)
        assert.equal(
          await reader.readContract({ address: contract, abi, functionName: 'owner' }),
          signer.address,
        )
        console.log(JSON.stringify({ contract, owner: signer.address }))
        await expect(p.locator('.chain-contract')).toContainText(contract.slice(-4), { timeout: 45000 })
      } else {
        await expect(p.locator('.chain-status.confirmed')).toContainText(hash.slice(-4), {
          timeout: 45000,
        })
      }
      console.log('confirmed', step, String(r.blockNumber), String(r.gasUsed))
    }
    phase = 'login'
    const res = await p.goto(site + '/web3/', { waitUntil: 'domcontentloaded' })
    assert.equal(res?.status(), 200)
    await p.locator('.chain-user button').click()
    await p.locator('.wallet-choice').click()
    await expect(p.locator('.top-wallet')).toContainText(signer.address.slice(-4), { timeout: 30000 })
    phase = 'gas'
    await button('测试币').click()
    await button('申请测试手续费').click()
    await expect(dialog).toContainText('领取成功', { timeout: 75000 })
    await button('关闭').click()
    await p.locator('.chain-contract>button').click()
    await button('部署新合约').click()
    await sign('deploy')
    assert(contract)
    await p.locator('.credit-get').click()
    await sign('faucet')
    await button('创建自定义市场').click()
    const now = Number((await reader.getBlock()).timestamp)
    end = BigInt(Math.ceil((now + 160) / 60) * 60)
    console.log('deadline UTC', new Date(Number(end) * 1000).toISOString())
    await dialog.getByLabel('预测问题').fill(title)
    await dialog.getByLabel('结算规则和依据').fill(rules)
    await dialog.getByLabel('截止时间').fill(new Date(Number(end) * 1000).toISOString().slice(0, 16))
    await dialog.getByLabel('初始 YES 概率 (%)').fill('62')
    await button('核对市场').click()
    await sign('createMarket')
    await p.locator('.chain-market').filter({ hasText: title }).click()
    await p.locator('#chain-shares').fill('100')
    await p.locator('.chain-submit').click()
    await sign('buy')
    await button('我的持仓').click()
    await button('卖出').click()
    await p.locator('#chain-shares').fill('35')
    await p.locator('.chain-submit').click()
    await sign('sell')
    const position = () =>
      reader.readContract({
        address: contract!,
        abi,
        functionName: 'position',
        args: [1n, signer.address],
      })
    assert.equal((await position()).yes, 65n)
    phase = 'deadline'
    console.log('waiting for test market maturity')
    await expect(button('公布 YES')).toBeVisible({ timeout: 270000 })
    await expect
      .poll(async () => Number((await reader.getBlock()).timestamp), {
        intervals: [1500, 3000],
        timeout: 35000,
      })
      .toBeGreaterThanOrEqual(Number(end))
    await button('公布 YES').click()
    await sign('resolve')
    await button('领取结算').click()
    await expect(dialog).toContainText('65.00 PX')
    await sign('claim')
    phase = 'verify'
    assert.equal(hashes.length, plan.length)
    assert.equal((await position()).payout, 6500n)
    const account = await reader.readContract({
      address: contract,
      abi,
      functionName: 'account',
      args: [signer.address],
    })
    assert.equal(account.nonce, 2n)
    await button('交易记录').click()
    await expect(p.locator('.chain-receipt')).toHaveCount(7)
    await expect(p.locator('.chain-receipt').filter({ hasText: '领取结算' })).toContainText('65.00 PX')
    await p.locator('.top-wallet').click()
    await button('退出钱包登录').click()
    await expect(p.locator('.top-wallet')).toHaveText('钱包登录')
    console.log(
      'verified',
      signatures,
      'signature,',
      hashes.length,
      'tx, payout=6500 cents, cash=' + String(account.balance),
    )
  } finally {
    await b.close()
  }
}
main().catch((err: unknown) => {
  // Avoid printing signed messages or large calldata on a failure.
  const e = err as { name?: string; message?: string; shortMessage?: string }
  console.error(
    'Stopped at ' + phase,
    e.name,
    String(e.shortMessage || e.message)
      .split('\n')[0]
      .slice(0, 125),
  )
  process.exitCode = 1
})
