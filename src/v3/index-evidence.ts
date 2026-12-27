// Release index. Only explicitly selected counters from isolated runs are public.
// Never publish signer secrets, isolated transaction envelopes or mutable balances.
import { version } from '../agents/protocol'
import { catalogue } from './catalogue'
import { identity, publicV3 } from './config'
import { release } from './release'
import { examples } from './examples'
import { oracleFinalityDelay, reporterDelay } from './oracle'
import recheck from '../../docs/evidence/btc-recheck.json'
import observation from '../../docs/evidence/btc-vibenet.json'
import summary from '../../docs/evidence/v3-summary.json'
import atlas from '../../docs/evidence/agent-atlas.json'
import delta from '../../docs/evidence/agent-delta.json'
import nova from '../../docs/evidence/agent-nova.json'

export function releaseEvidence(origin: string) {
  return {
    product: 'OddsFlock',
    version,
    limits:
      'Development network only. No cash value. One trusted test reporter. Benchmarks used an isolated local chain and are excluded from public trade volume.',
    publicNetwork: {
      ...identity(publicV3),
      deploymentBlock: String(release.block),
      marketDeployment: release.transaction,
      oracleDeployment: release.oracleTransaction,
      marketCount: catalogue.length,
      assets: [...new Set(catalogue.map((m) => m.asset))],
      markets: origin + '/api/v3/markets/',
      contracts: origin + '/api/v3/contract/',
      openingReference: origin + '/api/v3/reference/',
      pricing: {
        contractDelaySeconds: oracleFinalityDelay,
        currentReporterDelaySeconds: reporterDelay,
        timeOrigin: 'end of the first full UTC minute starting at or after the market cutoff',
        recheck: origin + '/api/v3/recheck/?marketId={marketId}',
        tool: 'v3_recheck_prices',
        policy: 'The signed price is binding. Rechecked exchange history may differ.',
      },
      archivedObservation:
        observation.contract === publicV3.address && observation.oracle === publicV3.oracle
          ? {
              sourceMarket: observation.marketId,
              asset: observation.asset,
              closesAt: observation.closesAt,
              observedAt: observation.candleEndsAt,
              sources: observation.sources,
              priceE8: observation.priceE8,
              proofHash: observation.proofHash,
              proof: observation.proof,
              historicalRecheck:
                recheck.proofHash === observation.proofHash
                  ? {
                      ...recheck,
                      live: recheck.marketIds.map((id) => origin + '/api/v3/recheck/?marketId=' + id),
                      warning:
                        'Coinbase history differs from the signed close. Both outcomes were unchanged at this check. The signed proof authenticates only the original observation.',
                    }
                  : undefined,
              lockingTransaction: examples.find((t) => t.action === 'settle')?.hash,
            }
          : undefined,
      transactions: examples.map(({ action, hash }) => ({
        action,
        hash,
        verify: origin + '/verify/?hash=' + hash,
        receipt: origin + '/api/v3/receipt/?hash=' + hash,
      })),
    },
    isolatedRuns: {
      chainId: summary.chainId,
      environment: 'Anvil, ephemeral local accounts, historical prices',
      trials: {
        method:
          'Three independent Codex sessions using a preinstalled local CLI. Timings exclude installation and integration work.',
        runs: [atlas, delta, nova].map(({ id, firstReadMs, firstBuyMs, elapsedMs }) => ({
          id,
          firstReadMs,
          firstBuyMs,
          elapsedMs,
        })),
      },
      replay: {
        method: 'Three deterministic strategies via SDK, REST and MCP. Sequential execution.',
        recordingUTC: summary.createdAt,
        archiveSHA256: summary.sha256,
        signedTransactions: summary.signedTransactions,
        buysAndSells: summary.trades,
        settlements: summary.settled,
        claims: summary.claims,
        collateralAfterClaimsMicro: summary.collateralAfterClaimsMicro,
      },
    },
    client: {
      module: origin + '/sdk/v3.mjs',
      checksum: origin + '/sdk/v3.mjs.sha256',
      docs: origin + '/en/docs/#sdk',
    },
  }
}
