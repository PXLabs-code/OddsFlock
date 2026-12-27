// Publish only the browser-safe client surface. No server modules, credentials,
// deployment tooling, source maps, dynamic imports or private repository access.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, writeFile, lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const project = fileURLToPath(new URL('../', import.meta.url))
export async function publicSdk() {
  const assets = {}
  for (const [v, entry] of [
    ['v3', 'v3.ts'],
    ['delegate', 'delegate.ts'],
    ['v2', 'index.ts'],
  ]) {
    const name = v + '.mjs'
    const out = await build({
      absWorkingDir: project,
      preserveSymlinks: true,
      entryPoints: ['packages/agent-client/' + entry],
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
      banner: {
        js:
          '// OddsFlock ' +
          v.toUpperCase() +
          ' · Public testnet client. No signing or broadcasting.\n// Independently verify the release and local budget before authorizing any call.',
      },
    })
    const output = Object.values(out.metafile.outputs)[0]
    assert.equal(out.outputFiles.length, 1)
    assert.equal(output.imports.length, 0)
    for (const f of Object.keys(output.inputs)) {
      assert(
        /^(node_modules\/|packages\/agent-client\/|src\/(agents|eth|web3|v3)\/|src\/v31\/(series\/|protocol\.ts$|contracts\/|directory\/sign\.ts$|keeper\/status\.ts$|delegate\/))/.test(
          f,
        ),
        'Unexpected SDK input ' + f,
      )
      assert(
        !/web3\/auth|oracle-sign|\/server\.|\/checkout\.|\/worker\.|\/evidence\.|\/execute\./.test(f),
        'Unexpected server or wallet code ' + f,
      )
    }
    assert(
      output.exports.includes(
        v === 'v3' ? 'createV3Client' : v === 'delegate' ? 'createDelegateClient' : 'createAgentClient',
      ),
    )
    if (v === 'v3')
      for (const name of [
        'createHubClient',
        'inspectSettlement',
        'createForecast',
        'forecastData',
        'prepareForecastPublication',
        'checkForecastPublication',
        'verifyForecast',
      ])
        assert(output.exports.includes(name))
    const [file] = out.outputFiles
    assert.doesNotMatch(
      file.text,
      /PX_V3_ORACLE_KEY|eth_sendRawTransaction|eth_sendTransaction|personal_sign|sourceMappingURL/,
    )
    const hash = createHash('sha256').update(file.contents).digest('hex')
    assets[name] = Buffer.from(file.contents)
    assets[name + '.sha256'] = Buffer.from(hash + '  ' + name + '\n')
  }
  const python = join(project, 'packages', 'python', 'oddsflock.py')
  assert((await lstat(python)).isFile())
  const py = await readFile(python)
  assert(py.length > 5000 && py.length <= 192 * 1024)
  assert.doesNotMatch(
    py.toString(),
    /PX_V3_ORACLE_KEY|eth_sendRawTransaction|eth_sendTransaction|personal_sign|subprocess\.|import (?:os|subprocess)/,
  )
  assets['oddsflock.py'] = py
  assets['oddsflock.py.sha256'] = Buffer.from(
    createHash('sha256').update(py).digest('hex') + '  oddsflock.py\n',
  )
  return assets
}
export async function verifySdk(directory) {
  const files = await publicSdk()
  for (const [name, data] of Object.entries(files)) {
    const file = join(directory, name)
    assert(
      (await lstat(file)).isFile() && data.equals(await readFile(file)),
      'Stale or invalid SDK asset: ' + name,
    )
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const folder = join(project, 'public', 'sdk')
  await mkdir(folder, { recursive: true })
  assert((await lstat(folder)).isDirectory())
  for (const [name, data] of Object.entries(await publicSdk())) {
    const file = join(folder, name)
    const old = await lstat(file).catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })
    assert(!old || old.isFile())
    await writeFile(file, data)
    if (name.endsWith('.sha256')) console.log(data.toString().trim())
  }
}
