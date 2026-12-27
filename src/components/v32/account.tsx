import { ChevronDown, CircleCheck, Cpu, RefreshCw, Scale, ScanLine } from 'lucide-react'
import { type FastReport, type LocalStats } from '@/v32/model'
import { language } from '../agents/common'
import { gas, px } from '../v3/format'
import { count, duration, Facts, ID, Stamp } from './parts'
import { useAudit } from './read'

function Audit({ en, fast }: { en: boolean; fast: FastReport }) {
  const t = language(en)
  const { read, data, busy, disabled, error, seconds } = useAudit(fast)
  return (
    <div className="lab-audit">
      <button type="button" disabled={disabled} onClick={read} className="ax-secondary">
        {busy ? <RefreshCw className="ax-spin" size={16} /> : <ScanLine size={17} />}
        {busy ? t('正在核对…', 'Verifying…') : t('核对最新区块', 'Verify latest block')}
        {seconds > 0 ? ' · ' + seconds + 's' : ''}
      </button>
      {error ? (
        <p role="alert">
          {t('当前无法完成链上核对，请稍后重试。', 'Live check unavailable. Try again later.')}
        </p>
      ) : (
        data &&
        !busy &&
        (data.verified ? (
          <p role="status" className="lab-live">
            <CircleCheck size={14} />
            <span>
              {t('核对通过', 'Verified')} · #{data.block} · <Stamp sec={data.time} /> UTC
            </span>
          </p>
        ) : (
          <p role="alert">
            {t(
              '当前链上数据与归档不符，请检查原始回执。',
              'Latest data differs from the archive. Check the original receipts.',
            )}
          </p>
        ))
      )}
    </div>
  )
}

export function Account({ en, fast }: { en: boolean; fast: FastReport }) {
  const t = language(en)
  const { ledger, receipts, checks } = fast
  const gasPaid = receipts.reduce((sum, r) => sum + BigInt(r.gasPrice) * BigInt(r.gasUsed), 0n)
  const claims = receipts.filter((r) => r.kind === 'claim').length
  const ids: [string, string][] = [
    [t('市场合约', 'Market contract'), fast.market],
    [t('预言机合约', 'Oracle contract'), fast.oracle],
    [t('价格签发者', 'Reporter'), fast.signer],
    [t('操作账户', 'Operator'), fast.operator],
    [t('受限 Agent', 'Delegated agent'), fast.agent],
  ]
  return (
    <section className="vx-card lab-panel">
      <div className="lab-section-title">
        <h2>
          <Scale size={18} />
          {t('测试网对账', 'Reconciliation')}
        </h2>
        <span className="lab-chip">
          {t('链', 'Chain')} {fast.chainId}
        </span>
      </div>
      {ledger ? (
        <>
          <div className="lab-amount">
            <span>{t('资金差额', 'Balance discrepancy')}</span>
            <strong>{px(ledger.deltaMicro, 2)}</strong>
            <span>
              {t('归档区块', 'Archived block')} #{ledger.block}
            </span>
          </div>
          <Facts
            items={[
              [t('未释放抵押', 'Open collateral'), px(ledger.collateralMicro, 2)],
              [t('操作账户余额', 'Operator balance'), px(ledger.ownerMicro, 2)],
              [t('已领取轮次', 'Claimed rounds'), claims + ' / 3'],
              [
                t('Agent 授权', 'Agent permission'),
                ledger.revoked ? t('已撤销', 'Revoked') : t('未撤销', 'Not revoked'),
              ],
            ]}
          />
          {fast.status === 'passed' && <Audit key={fast.market + ledger.blockHash} fast={fast} en={en} />}
        </>
      ) : (
        <p className="lab-muted">
          {t('首轮领取后显示账本与资金差额。', 'Balance and discrepancy appear after the first claim.')}
        </p>
      )}
      <details className="lab-expansion">
        <summary>
          {t('账本与权限检查', 'Ledger and permissions')}
          <ChevronDown size={16} />
        </summary>
        {ledger && (
          <>
            <Facts
              items={[
                [t('总发行量', 'Total issued'), px(ledger.supplyMicro, 2)],
                [t('流动性储备', 'Liquidity reserve'), px(ledger.liquidityMicro, 2)],
                [t('抵押总额', 'Collateral'), px(ledger.collateralMicro, 2)],
                [t('账户合计', 'All balances'), px(ledger.balancesMicro, 2)],
              ]}
            />
            <p className="lab-muted">
              {t(
                '差额等于总发行量扣除储备、抵押和所有账户余额。仅限本合约内记账，测试单位不可转让。',
                'Discrepancy equals supply less reserve, collateral and balances. Test units cannot be transferred.',
              )}
            </p>
          </>
        )}
        <Facts
          items={[
            [t('测试 ETH 手续费', 'Gas in test ETH'), gas(gasPaid.toString())],
            [t('越权模拟已拦截', 'Denied simulations'), checks.blockedUnauthorized],
            [t('越权成交', 'Unauthorized trades'), checks.unauthorized],
            [t('重复成交', 'Duplicate trades'), checks.duplicateTrades],
            [t('重复结算', 'Duplicate settlements'), checks.duplicateSettlements],
            [t('重复领取', 'Duplicate claims'), checks.duplicateClaims],
            [t('失败交易', 'Failed transactions'), checks.failed],
            [t('人工干预', 'Manual interventions'), checks.manualInterventions],
          ]}
        />
        <dl className="lab-hashes">
          {ids.map(([label, id]) => (
            <div key={id}>
              <dt>{label}</dt>
              <ID title={label} text={id} en={en} />
            </div>
          ))}
        </dl>
      </details>
    </section>
  )
}

export function Replay({ en, stats }: { en: boolean; stats: LocalStats }) {
  const t = language(en)
  return (
    <section className="vx-card lab-panel">
      <div className="lab-section-title">
        <h2>
          <Cpu size={17} />
          {t('本地压力测试', 'Local load test')}
        </h2>
        <span className="lab-chip">
          {t('隔离链', 'Local')} {stats.chainId}
        </span>
      </div>
      <div className="lab-amount">
        <span>{t('签名买卖交易', 'Signed trades')}</span>
        <strong>{count(stats.trades)}</strong>
        <span>
          {count(stats.agents)} {t('个策略钱包', 'strategy wallets')}
        </span>
      </div>
      <div>
        <div className="lab-split" aria-hidden="true">
          <i style={{ flex: stats.buys }} />
          <i style={{ flex: stats.sells }} />
        </div>
        <div className="lab-split-key">
          <span>
            {t('买入', 'Buys')} {count(stats.buys)}
          </span>
          <span>
            {t('卖出', 'Sells')} {count(stats.sells)}
          </span>
        </div>
      </div>
      <Facts
        items={[
          [t('已结算市场', 'Markets settled'), count(stats.settled) + ' / ' + count(stats.markets)],
          [t('领取次数', 'Claims'), count(stats.claims)],
          [t('资金差额', 'Balance discrepancy'), px(stats.deltaMicro, 2)],
          [t('耗时（分秒）', 'Elapsed (mm:ss)'), duration(stats.elapsedMs / 1000)],
        ]}
      />
      <p className="lab-muted">
        {t('本地回放使用 ', 'Local replay uses ')}
        {stats.observations}
        {t(
          ' 个历史价格样本。仅统计内部策略，交易量与测试网分开计算。',
          ' historical prices. Internal strategies only. Counts are separate from the testnet.',
        )}
      </p>
      <details className="lab-expansion">
        <summary>
          {t('回放与异常检查', 'Replay checks')}
          <ChevronDown size={16} />
        </summary>
        <Facts
          items={[
            [t('全部签名交易', 'All signed transactions'), count(stats.signed)],
            [t('每个钱包买卖次数', 'Trades per wallet'), count(stats.ordersPerAgent)],
            [t('已拦截的模拟请求', 'Denied simulations'), stats.rejected.length],
            [t('重复成交', 'Duplicate trades'), stats.duplicateTrades],
            [t('重复结算', 'Duplicate settlements'), stats.duplicateSettlements],
            [t('重复领取', 'Duplicate claims'), stats.duplicateClaims],
            [t('越权成交', 'Unauthorized trades'), stats.unauthorized],
            [t('失败交易', 'Failed transactions'), stats.failed],
            [t('未释放抵押', 'Open collateral'), px(stats.residualMicro, 2)],
          ]}
        />
        <dl className="lab-hashes">
          <dt>{t('摘要校验值', 'Summary digest')} · SHA-256</dt>
          <ID text={stats.summarySha256} title="SHA-256" en={en} />
        </dl>
      </details>
    </section>
  )
}
