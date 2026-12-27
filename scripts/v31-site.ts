/**
 * Anonymous check of the deployed V3.1 release, including every market batch.
 * Imports trusted local code only. Never takes a wallet, signs, posts or
 * requests an attestation for a price that has not already been locked.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { createHubClient, createV3Client, seriesDirectory } from '../packages/agent-client/v3'
import { published, ServiceError } from '../src/agents/protocol'
import { publicEvidence } from '../src/v31/evidence'
import {
  forecastGuidePath,
  forecastSchemaPath,
  publicForecastGuide,
  publicForecastSchema,
} from '../src/v31/directory/guide'
import { evidencePath } from '../src/v31/verified'
import { nextTerms } from '../src/v31/series/registry'

async function download(path: string) {
  const url = published + path
  const response = await fetch(url, {
    method: 'GET',
    credentials: 'omit',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    signal: AbortSignal.timeout(25000),
  })
  assert.equal(response.status, 200, path)
  assert(!response.headers.getSetCookie().some((v) => /px-wallet/i.test(v)))
  assert.equal(response.url, url)
  return response
}

// A single explicit overload cooldown for these reads. Never recover from an
// unexpected response, signature, state transition or locally rejected value.
async function read<T>(slug: string, action: () => Promise<T>) {
  try {
    return await action()
  } catch (error) {
    if (!(
      error instanceof ServiceError &&
      error.status === 503 &&
      error.code === 'RPC_UNAVAILABLE' &&
      error.retryAfterSeconds === 10
    ))
      throw error
    console.log(JSON.stringify({ event: 'read_cooldown', slug, seconds: 10 }))
    await pause(10000)
    return action()
  }
}

async function main() {
  assert.equal(process.argv.length, 2)
  const evidence = publicEvidence(published)
  const served = await (await download(evidencePath)).json()
  assert.deepEqual(served, evidence)
  const guide = await (await download(forecastGuidePath)).text()
  assert.equal(guide, publicForecastGuide(published))
  assert.deepEqual(await (await download(forecastSchemaPath)).json(), publicForecastSchema(published))
  for (const name of ['v3.mjs', 'delegate.mjs', 'v2.mjs', 'predictx.py']) {
    for (const file of [name, name + '.sha256']) {
      const served = await (await download('/sdk/' + file)).arrayBuffer()
      const expected = await readFile('public/sdk/' + file)
      assert(expected.equals(new Uint8Array(served)), file + ' differs from the local build')
    }
  }
  const hub = createHubClient()
  const catalogue = await hub.series()
  const after = Math.floor(Date.now() / 1000) + 180
  for (const asset of ['BTC', 'ETH', 'SOL'] as const) {
    const found = await hub.upcoming(asset, after)
    assert.deepEqual(found, nextTerms(asset, after))
  }
  const board = await hub.agents()
  assert(board.scope === 'public' && board.summary.available)
  assert((await hub.activity()).available)
  let verified = 0,
    settled = 0,
    observed = 0
  for (const s of seriesDirectory()) {
    const client = createV3Client({ series: s.slug })
    const book = await read(s.slug, () => client.markets())
    assert.equal(s.contract, book.contract)
    assert.equal(book.count, s.count)
    assert.equal(book.markets.length, s.count)
    const archive = evidence.series.find((a) => a.slug === s.slug)
    if (archive) {
      assert.equal(archive.contract, s.contract)
      for (const row of archive.markets) {
        if (row.status !== 'confirmed') continue
        const market = book.markets.find((m) => m.marketId === row.marketId)
        assert(
          market &&
            market.result === row.result &&
            market.proofHash === row.proofHash &&
            market.priceE8 === row.priceE8 &&
            market.sourceMarketId === row.sourceMarketId,
        )
        observed++
      }
    }
    const resolved = book.markets.filter((m) => m.status === 'resolved')
    // Sample the latest already locked price of each contract. No report can be
    // created by this lookup for a settled market.
    const row = resolved.at(-1)
    if (row) {
      const proof = await read(s.slug, () => client.oracle({ marketId: row.marketId }))
      assert.equal(proof.state, 'resolved')
      assert.equal(proof.proofHash, row.proofHash)
      assert.equal(proof.priceE8, row.priceE8)
      assert(proof.proof && proof.proof.length === 386, 'Missing signed price ' + s.slug)
    }
    console.log(
      JSON.stringify({
        series: s.slug,
        block: book.block.height,
        markets: book.count,
        settled: resolved.length,
        proofId: row?.marketId ?? null,
      }),
    )
    verified += s.count
    settled += resolved.length
  }
  assert.equal(verified, catalogue.marketCount)
  assert.equal(observed, evidence.totals.confirmed)
  console.log(
    JSON.stringify({
      event: 'site_verified',
      origin: published,
      series: catalogue.series.length,
      verified,
      settled,
      observed,
      rolls: evidence.rolls.length,
      wallet: evidence.walletTest.phase,
      publicForecasts: board.summary.forecasts,
      checkedAt: new Date().toISOString(),
    }),
  )
}
main().catch((e) => {
  console.error(
    'Site verification stopped:',
    e instanceof ServiceError ? e.code : e instanceof Error ? e.message.slice(0, 250) : 'Unknown error',
  )
  process.exitCode = 1
})
