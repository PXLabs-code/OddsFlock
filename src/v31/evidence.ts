// Only public receipts and aggregate test data belong here. Never expose signer,
// rehearsal request, local replay archive or keeper state through discovery.
import issuance from '../../docs/evidence/v31-publication.json'
import drill from '../../docs/evidence/v31-wallet-btc-hour-a.json'
import { verifiedSnapshot } from './verified'
import { settlementMetrics } from './verified/metrics'
import { replaySummary } from './replay/board'
import { seriesDirectory } from './series/registry'
import { walletRuntimeHash } from './contracts'

export function publicEvidence(origin: string) {
  const series = seriesDirectory()
  const tests = drill.steps.flatMap((s) => s.checks)
  return {
    ...verifiedSnapshot,
    measurements: {
      ...settlementMetrics(verifiedSnapshot),
      definition:
        'One assetCutoff is an asset and UTC close across contracts. Delays use nearest-rank seconds from reporter eligibility to block inclusion for confirmed YES or NO only. Empty percentiles are null.',
    },
    notice:
      'Base Vibenet test tokens only. This release snapshot counts verified receipts, not independent traders, markets with unique data, or mainnet liquidity. Unobserved rows do not imply failure. Check the live series status separately.',
    publication: {
      contractCount: series.length,
      marketCount: series.reduce((n, s) => n + s.count, 0),
      factory: issuance.factory,
      originalV3: origin + '/evidence/v3.json',
      directory: origin + '/api/v31/series/',
      transactions: issuance.transactions,
    },
    walletTest: {
      scope:
        'Internal, dedicated test accounts. Denials are pinned-block simulations, not sent transactions.',
      view: origin + '/en/delegate/?series=' + drill.edition.slug + '&wallet=' + drill.accounts.wallet,
      runtimeHash: walletRuntimeHash,
      edition: drill.edition,
      accounts: drill.accounts,
      phase: drill.phase,
      ledger: drill.ledger,
      receipts: drill.steps.map((s) => s.receipt),
      simulatedDenials: tests,
    },
    replay: {
      ...replaySummary,
      notice:
        'Internal historical replay on isolated chain 31337. No real funds, external agents or public volume.',
      directory: origin + '/api/v31/agents/?scope=internal',
    },
    monitor: origin + '/en/status/',
    live: origin + '/api/v31/status/',
  }
}
