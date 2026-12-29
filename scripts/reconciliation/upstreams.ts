// Offline verification of exact public-source bytes. No source project is
// executed and no contract can enter a reviewed registry from this output.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { requireFact } from '@/features/reconciliation/amount'
import { candidates } from '@/features/reconciliation/polygon'
import { digest } from './pages'

const projects = {
  'clob-client-v2': {
    revision: '7e4d142c1bfb0b76704cf9b3b403761c07dcfae3',
    files: ['src/config.ts'],
  },
  'conditional-tokens-contracts': {
    revision: 'a927b5a52cf9ace712bf1b5fe1d92bf76399e692',
    files: ['contracts/ConditionalTokens.sol'],
  },
  'ctf-exchange': {
    revision: 'ed5c7708b7be3aa98bf5f0c6602b57cc498e2ef4',
    files: ['src/exchange/interfaces/ITrading.sol'],
  },
  'ctf-exchange-v2': {
    revision: 'ccc0596074f4dfd62c944fbca4de252893b82b4b',
    files: [
      'README.md',
      'src/exchange/interfaces/ITrading.sol',
      'src/exchange/mixins/Events.sol',
      'src/exchange/mixins/Trading.sol',
      'src/collateral/CollateralToken.sol',
    ],
  },
  'exchange-fee-module': {
    revision: '1a3c31c48275a9adceb039a05cfcf15aba4629bc',
    files: ['src/interfaces/IFeeModule.sol'],
  },
  'neg-risk-ctf-adapter': {
    revision: 'f78b35b0863b4308a431ca307d06f49b2ea65e78',
    files: [
      'addresses.json',
      'src/interfaces/IFeeModule.sol',
      'src/interfaces/IConditionalTokens.sol',
      'src/interfaces/INegRiskAdapter.sol',
    ],
  },
  'polymarket-subgraph': {
    revision: '7a92ba026a9466c07381e0d245a323ba23ee8701',
    files: [
      'networks.yaml',
      'pnl-subgraph/subgraph.template.yaml',
      'pnl-subgraph/src/utils/updateUserPositionWithSell.ts',
      'pnl-subgraph/src/NegRiskAdapterMapping.ts',
    ],
  },
  'polymarket-v2-external': {
    revision: '741f8bbe88c3f29a1c55d1248a3dd411f622f111',
    files: [
      'README.md',
      'src/positionManager/PositionManager.sol',
      'src/libraries/Ids.sol',
      'src/exchange/Exchange.sol',
      'src/modules/abstract/BaseModule.sol',
      'src/modules/migration/BaseMigrationMixin.sol',
      'src/modules/NegRiskModule.sol',
      'src/modules/CombinatorialModule.sol',
      'src/routers/Router.sol',
      'src/utils/AutoRedeemer.sol',
    ],
  },
  'py-sdk': {
    revision: '8d7f6a75524375a5fcbf08cea9d137c0d262021a',
    files: ['src/polymarket/environments.py'],
  },
  'rs-clob-client-v2': {
    revision: '2a608dbbc5884be7076e2b33635318ceec2c5975',
    files: ['src/data/client.rs'],
  },
  'ts-sdk': {
    revision: '4e6c363532876956054865efe5648f4b5e4e2f93',
    files: [
      'packages/client/src/environments.ts',
      'packages/client/src/actions/portfolio.ts',
      'packages/client/src/actions/leaderboards.ts',
      'packages/bindings/src/data/portfolio.ts',
      'packages/bindings/src/data/activity.ts',
      'packages/bindings/src/data/leaderboard.ts',
      'packages/bindings/src/data/tokens.ts',
      'packages/bindings/src/data/resolutions.ts',
    ],
  },
}
const base = '.px-lab/pnl-validation'
const contracts = Object.entries(candidates).map(([kind, address]) => ({
  kind,
  address,
  mentions: [] as string[],
  deploymentConfirmed: false,
}))
const match = (file: string, bytes: Buffer) => {
  const rows = bytes.toString().toLowerCase().split('\n')
  for (const c of contracts) {
    const lines = rows.flatMap((line, i) => (line.includes(c.address) ? [i + 1] : []))
    if (lines.length) c.mentions.push(file + '#L' + lines.join(','))
  }
  return { sha256: digest(bytes), bytes: bytes.length }
}
const repositories = Object.entries(projects).map(([slug, project]) => {
  const repo = 'https://github.com/Polymarket/' + slug
  const { revision } = project
  const files = project.files.map((path) => {
    const bytes = execFileSync(
      'git',
      ['-C', join(base, 'upstream', slug), 'cat-file', 'blob', revision + ':' + path],
      { maxBuffer: 4 * 1024 * 1024 },
    )
    return { path, url: repo + '/blob/' + revision + '/' + path, ...match(slug + '/' + path, bytes) }
  })
  return { repo, revision, files }
})
const circleFile = join(base, 'circle/circle-fin-bridge-kit-1.17.7.tgz')
const bundle = digest(readFileSync(circleFile))
requireFact(
  bundle === '6a1470ff92fdf1a3ab3ff0b4078b3ec06a37e0532aaf57cbef293269225d502a',
  'CIRCLE_ARCHIVE_CHANGED',
)
const circle = {
  pkg: '@circle-fin/bridge-kit@1.17.7',
  bundle,
  path: 'package/chains.mjs',
  ...match(
    'circle/package/chains.mjs',
    execFileSync('tar', ['-xOf', circleFile, 'package/chains.mjs'], { maxBuffer: 5 * 1024 * 1024 }),
  ),
}
requireFact(
  contracts.every((c) => c.mentions.length),
  'UNSOURCED_CANDIDATE',
)
console.log(JSON.stringify({ repositories, circle, contracts }, null, 2))
