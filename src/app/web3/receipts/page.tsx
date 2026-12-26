'use client'
import Link from 'next/link'
import { useEffect, useState } from 'react'
import {
  ChartNoAxesCombined,
  CheckCheck,
  CircleAlert,
  CircleCheck,
  ClipboardCheck,
  Coins,
  Download,
  FileCode2,
  Layers3,
  LoaderCircle,
  RefreshCw,
  Scale,
  ShieldCheck,
  WalletCards,
} from 'lucide-react'
import { useX } from '@/components/exchange'
import { ChainLink, count, px, type Translate } from '@/components/onchain/shared'
import { archivedReport } from '@/web3/archive'
import { experiment, readProof, ProofUnavailable, type ProofStep } from '@/web3/proof'
import { runtimeHash } from '@/web3/contract'
import { Button } from '@/components/ui/button'
import '../market.css'
import './receipts.css'

type Result = Awaited<ReturnType<typeof readProof>>
const icons = {
  deploy: FileCode2,
  faucet: Coins,
  createMarket: Layers3,
  buy: ChartNoAxesCombined,
  sell: ChartNoAxesCombined,
  resolve: Scale,
  claim: ClipboardCheck,
}
function labels(t: Translate) {
  return {
    deploy: [
      t('部署合约', 'Deploy contract'),
      t(
        '为实验单独部署合约，核对创建字节码与运行时代码。',
        'A separate contract was deployed. Creation and runtime code are checked against this release.',
      ),
    ],
    faucet: [
      t('领取测试积分', 'Claim credits'),
      t(
        '实验钱包首次从此合约领取 10,000 PX，积分仅在此合约内使用。',
        'The wallet received 10,000 test credits usable only in this contract.',
      ),
    ],
    createMarket: [
      t('创建市场', 'Create market'),
      t(
        '初始 YES 价格为 62¢。实验问题是部署者在截止时是否正好持有 65 份 YES。',
        'The market opened at 62¢. Will the deployer hold exactly 65 YES shares at close?',
      ),
    ],
    buy: [
      t('买入 100 份 YES', 'Buy 100 YES'),
      t(
        '合约按池内储备计算成本。买入 100 份后，持仓为 100 份 YES。',
        'The pool calculated the cost of 100 YES shares. The wallet now held 100 shares.',
      ),
    ],
    sell: [
      t('卖出 35 份 YES', 'Sell 35 YES'),
      t(
        '卖出 35 份，剩余 65 份。成交回款以链上事件为准。',
        'The wallet sold 35 shares and kept 65. Proceeds come from the trade event.',
      ),
    ],
    resolve: [
      t('公布结果 YES', 'Resolve YES'),
      t(
        '市场截止后，部署者按规则公布结果。此实验使用自定义市场，判定权归部署者。',
        'After close the deployer reported YES. This was an owner-resolved custom market.',
      ),
    ],
    claim: [
      t('领取 65 PX', 'Claim 65 PX'),
      t(
        '65 份 YES 按每份 1 PX 结算。领取标记已写入合约，不能再次领取。',
        'Each of the 65 YES shares paid 1 PX. This claim is recorded on-chain and cannot be repeated.',
      ),
    ],
  }
}
function when(at: number) {
  return new Date(at).toISOString().slice(11, 19)
}
function signed(n: bigint) {
  return (n < 0n ? '−' : n > 0n ? '+' : '') + px(n < 0n ? -n : n)
}
function download(result: Result) {
  const file = new Blob(
    [
      JSON.stringify(
        {
          network: 'Tempo Moderato',
          chainId: 42431,
          account: experiment.user,
          contract: experiment.contract,
          runtimeHash,
          units: 'PX cents, whole shares, UTC milliseconds',
          ...result,
        },
        (_, v) => (typeof v === 'bigint' ? v.toString() : v),
        2,
      ),
    ],
    { type: 'application/json' },
  )
  const a = document.createElement('a')
  a.href = URL.createObjectURL(file)
  a.download = 'PredictX-Moderato-receipts.json'
  a.click()
  window.setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}
export default function Receipts() {
  const { t } = useX()
  const [result, set] = useState<Result>()
  const [failure, fail] = useState<'' | 'network' | 'mismatch'>(''),
    [request, retry] = useState(0)
  const [selected, pick] = useState<ProofStep['step']>('claim')
  const labelsByStep = labels(t)
  useEffect(() => {
    let active = true
    readProof()
      .then((data) => {
        if (active) set(data)
      })
      .catch((error: unknown) => {
        if (active) fail(error instanceof ProofUnavailable ? 'network' : 'mismatch')
      })
    return () => {
      active = false
    }
  }, [request])
  const archived = failure === 'network' && !!archivedReport
  const report = result ?? (archived ? archivedReport : undefined)
  const row = report?.steps.find((s) => s.step === selected)
  const cash = report?.steps.at(-1)?.cashCents
  const profit = cash !== undefined ? cash - 1000000n : undefined
  const refresh = () => {
    fail('')
    set(undefined)
    retry((i) => i + 1)
  }
  return (
    <div className="web3 proof">
      <div className="proof-path">
        <Link href="/web3/">{t('链上市场', 'On-chain markets')}</Link>
        <span>/</span>Tempo Moderato
      </div>
      <div className="chain-heading">
        <h1>{t('测试网交易回执', 'Testnet receipts')}</h1>
        <Button variant="outline" size="sm" disabled={!result} onClick={() => result && download(result)}>
          <Download />
          {t('导出 JSON', 'Export JSON')}
        </Button>
      </div>
      <p className="proof-intro">
        {t('2026.12.26 · 独立实验钱包 · PX 无现金价值', 'Dec 26, 2026 · Test wallet · No cash value')}
      </p>
      {archived && (
        <div className="proof-archive" role="status">
          <CircleAlert size={17} />
          <span>
            <b>{t('历史存档', 'Archived report')}</b>
            {t(
              ' · 节点暂不可用，未实时核验。存档区块 ',
              ' · RPC unavailable. Not verified live. Archived at block ',
            )}
            #{String(report?.height)}
          </span>
        </div>
      )}
      <section className="panel proof-stats" aria-label={t('结算摘要', 'Settlement summary')}>
        <div>
          <span>{t('初始测试积分', 'Starting credits')}</span>
          <b>
            {report ? '10,000.00' : '—'} <small>PX</small>
          </b>
        </div>
        <div>
          <span>{t('结算后余额', 'Closing balance')}</span>
          <b>
            {cash !== undefined ? px(cash) : '—'} <small>PX</small>
          </b>
        </div>
        <div>
          <span>{t('实验净收益', 'Net result')}</span>
          <b className="up">
            {profit !== undefined ? signed(profit) : '—'} <small>PX</small>
          </b>
        </div>
        <div>
          <span>{t('回执校验', 'Receipts')}</span>
          <b>
            {result ? (
              <>
                <CircleCheck size={21} /> {result.steps.length} / {experiment.steps.length}
              </>
            ) : failure ? (
              '—'
            ) : (
              <LoaderCircle className="animate-spin" size={20} />
            )}
          </b>
        </div>
      </section>
      {archived ? null : failure ? (
        <div className="chain-warning" role="alert">
          <CircleAlert size={18} />
          <span>
            {t(
              '网络不可用或链上数据与记录不一致，暂时无法核验。可在区块浏览器中逐笔核对。',
              'The RPC is unavailable or returned inconsistent records. Check the explorer or retry.',
            )}
          </span>
          <button className="chain-link" onClick={refresh}>
            {t('重新核验', 'Verify again')}
          </button>
        </div>
      ) : !result ? (
        <div className="proof-loading" role="status">
          <LoaderCircle size={17} className="animate-spin" />
          {t(
            '正在核对交易输入、区块、合约事件和余额…',
            'Checking transaction inputs, blocks, contract events and balance…',
          )}
        </div>
      ) : null}
      <div className="proof-grid">
        <section className="panel proof-list">
          <div className="proof-title">
            <h2>{t('交易明细', 'Transactions')}</h2>
            <span>UTC · PX</span>
          </div>
          <div className="proof-row proof-caption">
            <span>{t('操作', 'Action')}</span>
            <span>{t('积分变化', 'Change')}</span>
            <span>{t('余额', 'Balance')}</span>
          </div>
          {experiment.steps.map((entry, i) => {
            const current = report?.steps[i]
            const Icon = icons[entry.step]
            const change = current?.delta ?? 0n
            return (
              <button
                className="proof-row"
                aria-pressed={selected === entry.step}
                key={entry.hash}
                onClick={() => {
                  pick(entry.step)
                  if (innerWidth <= 760)
                    document
                      .getElementById('receipt-details')
                      ?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
                }}
              >
                <span className="proof-action">
                  <span className="proof-icon">
                    <Icon size={19} />
                  </span>
                  <span>
                    <strong>{labelsByStep[entry.step][0]}</strong>
                    <small>{current ? when(current.at) : '—'}</small>
                  </span>
                </span>
                <strong className={change < 0n ? 'down' : change > 0n ? 'up' : 'muted'}>
                  {change ? signed(change) : '—'}
                </strong>
                <span>{current ? px(current.cashCents) : '—'}</span>
              </button>
            )
          })}
        </section>
        <section className="panel proof-inspect" id="receipt-details" aria-live="polite">
          <div className="proof-title">
            <h2>{labelsByStep[selected][0]}</h2>
            {result && row && (
              <span className="proof-ok">
                <CheckCheck size={15} />
                {t('已核对', 'Verified')}
              </span>
            )}
          </div>
          <p>{labelsByStep[selected][1]}</p>
          <dl>
            <div>
              <dt>{t('交易', 'Transaction')}</dt>
              <dd>
                <ChainLink
                  net={42431}
                  value={experiment.steps.find((v) => v.step === selected)!.hash}
                  tx
                />
              </dd>
            </div>
            <div>
              <dt>{t('区块', 'Block')}</dt>
              <dd>{row ? '#' + row.block : '—'}</dd>
            </div>
            <div>
              <dt>{t('时间', 'Time')} · UTC</dt>
              <dd>{row ? when(row.at) : '—'}</dd>
            </div>
            <div>
              <dt>{t('消耗 Gas', 'Gas used')}</dt>
              <dd>{row ? count(row.gas) : '—'}</dd>
            </div>
            <div>
              <dt>{t('YES 持仓', 'YES position')}</dt>
              <dd>
                {row ? (row.step === 'claim' ? t('65 份已兑付', '65 redeemed') : count(row.yes)) : '—'}
              </dd>
            </div>
          </dl>
          <div className="proof-title">
            <h2>
              <WalletCards size={17} />
              {t('实验账户', 'Test account')}
            </h2>
          </div>
          <dl>
            <div>
              <dt>{t('钱包', 'Wallet')}</dt>
              <dd>
                <ChainLink net={42431} value={experiment.user} />
              </dd>
            </div>
            <div>
              <dt>{t('合约', 'Contract')}</dt>
              <dd>
                <ChainLink net={42431} value={experiment.contract} />
              </dd>
            </div>
          </dl>
          <details>
            <summary>{t('运行时代码哈希', 'Runtime code hash')}</summary>
            <code>{runtimeHash}</code>
          </details>
        </section>
      </div>
      <div className="proof-verification">
        {result && <ShieldCheck size={17} />}
        <span>
          {result
            ? t(
                '已对照合约事件复算积分，读取至区块 ',
                'Balances checked against contract events at block ',
              ) + String(result.height)
            : t('仅查询 Tempo Moderato，无需登录或签名。', 'Reads only. No wallet connection required.')}
        </span>
        <button type="button" disabled={!result && !failure} onClick={refresh}>
          <RefreshCw size={14} />
          {t('重新核验', 'Verify again')}
        </button>
      </div>
      <p className="proof-note">
        {t(
          '本页只展示独立测试账户的 7 笔交易。测试手续费由水龙头提供，单独支付。回执核验不构成独立安全审计。',
          'Seven transactions from a dedicated test account. The faucet supplied test gas, paid separately. Receipt verification is not an independent security audit.',
        )}
      </p>
    </div>
  )
}
