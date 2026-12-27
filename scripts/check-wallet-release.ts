import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { published } from '../src/agents/protocol'
import { defaultChain } from '../src/web3/networks'
import { walletReadOnly } from '../src/web3/wallet-policy'
import { releaseInputs } from './release-inputs.mjs'
import { walletAcceptance } from './wallet-acceptance'

async function regular(path: string) {
  if (!(await lstat(path)).isFile()) throw Error('file')
  return readFile(path)
}

async function candidate() {
  const receipt = JSON.parse((await regular('dist/release.json')).toString())
  if (receipt.origin !== published || receipt.chainId !== defaultChain) return null
  const worker = await regular('dist/server/index.js')
  const bindings = worker.toString().match(/WALLET_ORIGIN:"https:\/\/[^"]+"/g)
  if (bindings?.length !== 1 || bindings[0] !== 'WALLET_ORIGIN:' + JSON.stringify(published)) return null
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('base64')
  if (receipt.sha256['server/index.js'] !== digest(worker)) return null
  for (const path of await releaseInputs(process.cwd()))
    if (receipt.sha256[path] !== digest(await regular(path))) return null
  return createHash('sha256').update(worker).digest('hex')
}

async function evidence() {
  const path = '.px-lab/wallet-acceptance.json'
  if ((await lstat(path)).size > 16384) return null
  return JSON.parse((await regular(path)).toString())
}

async function check() {
  const blockers = walletAcceptance(await evidence().catch(() => null), {
    origin: published,
    workerSha256: await candidate().catch(() => null),
    readOnly: walletReadOnly(published, process.env.WALLET_READ_ONLY),
  })
  if (blockers.length) {
    console.error('BLOCKED', ...blockers)
    process.exitCode = 1
  } else {
    console.log('Evidence complete. Independent verification and release authorization still required.')
  }
}

void check().catch(() => {
  console.error('BLOCKED CHECK_FAILED')
  process.exitCode = 1
})
