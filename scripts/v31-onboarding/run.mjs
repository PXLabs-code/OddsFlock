// Run each path from a fresh, anonymous discovery request. No URLs or
// credentials from arguments, environment overrides or remote manifests.
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { keccak256 } from 'viem'
import { publicSdk } from '../build-sdk.mjs'
import { connect, check, limited, origin, sha } from './discover.mjs'

// Published deployment identities. No owner key or signature is needed.
export const publisher = '0x25156Cd1237837fF555620Fa3d388D9127F4C340'
export const v3Tester = '0xc5874e8630d11Bc5B12029eEE72325248ca399f0'
const paths = ['node', 'python', 'mcp']
const maxMs = 300_000
const suitable = (m) => m.status === 'open' && m.closesAt > Date.now() / 1000 + 180
const buy = (m) => ({ marketId: m.marketId, side: 'YES', action: 'buy', shares: 1 })

async function javascript(sdk, connection, useMcp, stage, first) {
  const pinned = sdk.seriesDirectory()
  const send = connection.adapter(pinned, useMcp)
  const hub = sdk.createHubClient({ origin, fetch: send })
  const client = (series) => sdk.createV3Client({ origin, series, fetch: send })
  stage('series')
  const registry = await hub.series()
  const available = registry.series.filter(
    (s) => s.slug !== 'v3' && s.lastCutoff > Date.now() / 1000 + 180,
  )
  const slug = (available.find((s) => s.slug === 'daily') ?? available[0])?.slug
  check(slug, 'NO_OPEN_SERIES')
  const px = client(slug)
  stage('markets')
  const book = await px.markets({ status: 'open' })
  const market = book.markets.find(suitable)
  check(market, 'NO_OPEN_MARKET')
  stage('quote')
  const q = await px.quote(buy(market))
  first({
    series: slug,
    marketId: market.marketId,
    asset: market.asset,
    amountMicro: q.amountMicro,
    yesBps: q.beforeYesBps,
    height: q.block.height,
    deadline: q.deadline,
  })
  stage('status')
  const status = await hub.status(slug)
  const state = status.markets.find((m) => m.marketId === market.marketId)
  check(state?.state === 'open' && state.targetE8 === market.targetE8, 'STATUS_MISMATCH')
  stage('portfolio')
  const balances = await px.portfolio({ from: publisher, marketId: market.marketId })
  check(!balances.faucetClaimed && BigInt(balances.gasBalanceWei) > 0n, 'FAUCET_PRECONDITION')
  stage('public-agents')
  const publicAgents = await hub.agents('public')
  check(
    publicAgents.summary.available === true &&
      Number.isSafeInteger(publicAgents.summary.wallets) &&
      publicAgents.summary.wallets >= 0,
    'DIRECTORY_UNAVAILABLE',
  )
  stage('profile')
  const { agent } = await hub.profile('s01', 'internal')
  check(
    agent.samples === agent.predictions.length &&
      agent.samples >= 100 &&
      Number.isSafeInteger(agent.brierE8) &&
      agent.brierE8 >= 0 &&
      agent.brierE8 <= 100_000_000,
    'PROFILE_MISMATCH',
  )
  stage('faucet-simulation')
  const faucet = { action: 'faucet', from: publisher }
  const test = await px.prepare(faucet)
  const tx = sdk.verifyV3Intent(faucet, test, sdk.seriesBySlug(slug).net)
  check(
    tx.to === book.contract &&
      tx.data === '0xde5f72fd' &&
      test.simulationResult === '10000000000' &&
      BigInt(test.feeWei) <= BigInt(balances.gasBalanceWei),
    'FAUCET_MISMATCH',
  )
  stage('v3-markets')
  const original = client('v3')
  const oldMarket = (await original.markets({ status: 'open' })).markets.find(suitable)
  check(oldMarket, 'NO_ORIGINAL_MARKET')
  stage('v3-portfolio')
  const account = await original.portfolio({ from: v3Tester, marketId: oldMarket.marketId })
  stage('v3-quote')
  const order = buy(oldMarket)
  const { amountMicro } = await original.quote(order)
  check(account.faucetClaimed && BigInt(account.balanceMicro) >= BigInt(amountMicro), 'V3_BALANCE')
  const trade = {
    ...order,
    from: v3Tester,
    expectedMicro: amountMicro,
    limitMicro: amountMicro,
    expectedNonce: account.nonce,
  }
  stage('buy-simulation')
  const plan = await original.prepare(trade)
  const call = sdk.verifyV3Intent(trade, plan, sdk.publicV3)
  check(call.value === '0x0' && BigInt(plan.feeWei) <= BigInt(account.gasBalanceWei), 'GAS_LIMIT')
  return {
    state: state.state,
    balanceMicro: balances.balanceMicro,
    publicWallets: publicAgents.summary.wallets,
    internalId: agent.id,
    internalSamples: agent.samples,
    internalBrierE8: agent.brierE8,
    faucet: { series: slug, inputHash: test.inputHash, amountMicro: test.simulationResult },
    buy: { series: 'v3', marketId: oldMarket.marketId, inputHash: plan.inputHash, amountMicro },
  }
}

// Only offline tests use the bridge. Production Python uses urllib against
// its compiled-in HTTPS origin and never accepts another network endpoint.
async function python(trusted, stage, first, offline) {
  const source = fileURLToPath(new URL('./route.py', import.meta.url))
  const child = spawn('python3', ['-I', '-B', source], {
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: maxMs,
  })
  const status = new Promise((resolve) => {
    child.once('error', () => resolve(-1))
    child.stdin.once('error', () => resolve(-1))
    child.once('close', resolve)
  })
  const lines = createInterface({ input: child.stdout })
  const emit = (x) => child.stdin.write(JSON.stringify(x) + '\n')
  emit({
    digest: sha(trusted['oddsflock.py']),
    publisher,
    v3Tester,
    now: offline ? Math.floor(Date.now() / 1000) : null,
  })
  let value, failure, verified
  try {
    for await (const text of lines) {
      const msg = JSON.parse(text)
      if (msg.step) stage(msg.step)
      else if (msg.first) first(msg.first)
      else if (msg.check) {
        // Python's standard library cannot authenticate Ethereum input hashes.
        // Check the local unsigned bytes here, never invoke a signer or RPC.
        check(
          /^0x205d9271[0-9a-f]{384}$/.test(msg.check.data) &&
            keccak256(msg.check.data) === msg.check.reportedHash,
          'UNVERIFIED_INPUT_HASH',
        )
        verified = msg.check.reportedHash
      } else if (msg.done) value = msg.done
      else if (msg.error) failure = msg.error
      else if (msg.offline && offline) {
        const { path, params, body } = msg.offline
        check(path.startsWith('/api/') && !path.includes('..') && !path.includes('?'), 'BAD_FIXTURE')
        const query = params && Object.keys(params).length ? '?' + new URLSearchParams(params) : ''
        const options = body
          ? {
              method: 'POST',
              body: JSON.stringify(body),
              headers: { 'content-type': 'application/json' },
            }
          : {}
        const r = await offline(origin + path + query, options)
        emit(JSON.parse((await limited(r)).toString('utf8')))
      } else throw Error('PYTHON_PROTOCOL')
    }
    const exit = await status
    check(exit === 0 && !failure && value, failure ?? 'PYTHON_FAILED')
    check(verified && value.buy?.inputHash === verified, 'UNVERIFIED_INPUT_HASH')
    return value
  } finally {
    child.stdin.end()
    if (child.exitCode === null) child.kill()
  }
}

const safe = (e) => {
  const name = e?.code ?? e?.message
  return typeof name === 'string' && /^[A-Z][A-Z0-9_]{0,60}$/.test(name) ? name : 'UNEXPECTED_RESPONSE'
}

export async function runPath(path, trusted, offline) {
  check(paths.includes(path), 'INVALID_PATH')
  const connection = connect(offline)
  const result = {
    path,
    startedAt: new Date().toISOString(),
    ok: false,
    signed: false,
    broadcast: false,
    rpcVerified: false,
  }
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  const stage = (label) => {
    result.step = label
    check(result.firstQuoteMs !== undefined || elapsed() < maxMs, 'QUOTE_TOO_SLOW')
  }
  const first = (quote) => {
    check(
      result.firstQuoteMs === undefined &&
        quote.series !== 'v3' &&
        Number.isSafeInteger(quote.yesBps) &&
        quote.yesBps > 0 &&
        quote.yesBps < 10000 &&
        /^[1-9][0-9]{0,6}$/.test(quote.amountMicro) &&
        BigInt(quote.amountMicro) <= 1_000_000n &&
        quote.deadline > Date.now() / 1000 + 3,
      'BAD_QUOTE',
    )
    result.firstQuote = quote
    result.firstQuoteMs = elapsed()
    check(result.firstQuoteMs < maxMs, 'QUOTE_TOO_SLOW')
  }
  let folder
  try {
    result.discovery = await connection.discovery(stage)
    result.discoveryMs = elapsed()
    result.sdkSHA256 = await connection.downloads(trusted, stage)
    result.verifiedMs = elapsed()
    stage('local-sdk')
    if (path === 'python') result.review = await python(trusted, stage, first, offline)
    else {
      // Write the local, audited esbuild output only. Server bytes are discarded.
      folder = await mkdtemp(join(tmpdir(), 'px-client-'))
      const bundle = join(folder, 'v3.mjs')
      await writeFile(bundle, trusted['v3.mjs'], { mode: 0o400, flag: 'wx' })
      const sdk = await import(pathToFileURL(bundle).href)
      result.review = await javascript(sdk, connection, path === 'mcp', stage, first)
    }
    check(
      result.firstQuoteMs !== undefined &&
        result.review.buy?.series === 'v3' &&
        result.review.faucet?.series === result.firstQuote.series,
      'MISSING_RESULT',
    )
    stage('complete')
    result.ok = true
  } catch (error) {
    result.error = safe(error)
  } finally {
    if (folder) await rm(folder, { force: true, recursive: true })
    result.elapsedMs = elapsed()
  }
  return result
}

export async function runSuite({ trusted, offline, selected = paths } = {}) {
  const local = trusted ?? (await publicSdk())
  const runs = []
  for (const route of selected) runs.push(await runPath(route, local, offline))
  return {
    scope: 'internal',
    environment: offline ? 'offline' : 'public-testnet',
    origin,
    startedFrom: 'llms.txt',
    targetMs: maxMs,
    checkedAt: new Date().toISOString(),
    ok: runs.length > 0 && runs.every((r) => r.ok),
    runs,
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  check(args.length === 0 || (args.length === 1 && paths.includes(args[0])), 'USAGE_NODE_PYTHON_MCP')
  runSuite({ selected: args.length ? args : paths })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2))
      if (!report.ok) process.exitCode = 1
    })
    .catch((error) => {
      console.error(safe(error))
      process.exitCode = 1
    })
}
