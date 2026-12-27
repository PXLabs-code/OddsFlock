import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { factoryBytecode, walletBytecode } from '../../scripts/v31-contracts/bytecode'
import { bytecode as marketBytecode, oracleBytecode } from '../../scripts/v3-bytecode'

test('delegate browser bundle contains only approved read-only methods and wallet creation code', async () => {
  const bundle = await build({
    entryPoints: ['packages/agent-client/delegate.ts'],
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    write: false,
    bundle: true,
    minify: true,
    treeShaking: true,
    legalComments: 'eof',
    sourcemap: false,
    metafile: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const output = Object.values(bundle.metafile.outputs)[0]
  assert.equal(bundle.outputFiles.length, 1)
  assert.equal(output.imports.length, 0)
  assert.deepEqual(output.exports.sort(), ['AgentError', 'createDelegateClient', 'verifyDelegateIntent'])
  for (const path of Object.keys(output.inputs)) {
    assert.match(
      path,
      /^(node_modules\/|packages\/agent-client\/|src\/(agents|eth|web3|v3)\/|src\/v31\/(series\/|protocol\.ts$|contracts\/|delegate\/))/,
    )
    assert.doesNotMatch(
      path,
      /web3\/auth|oracle-sign|\/server\.|\/checkout\.|\/worker\.|\/evidence\.|\/execute\./,
    )
  }
  const text = bundle.outputFiles[0].text
  assert.doesNotMatch(
    text,
    /PX_V3_ORACLE_KEY|eth_sendRawTransaction|eth_sendTransaction|eth_signTypedData|personal_sign|sourceMappingURL/,
  )
  assert(text.includes(walletBytecode))
  for (const forbidden of [factoryBytecode, marketBytecode, oracleBytecode])
    assert(!text.includes(forbidden.slice(2)))
})
