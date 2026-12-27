'use client'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { isHash, type Address, type Hash } from 'viem'
import { AlertCircle, CheckCircle2, LoaderCircle, RefreshCw, ShieldCheck } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { useWallet } from '../wallet'
import { short, watchWallet } from '@/web3/client'
import { ServiceError } from '@/agents/protocol'
import { seriesBySlug } from '@/v31/series/registry'
import {
  delegateEntries,
  delegateUnresolved,
  dismissDelegate,
  reconcileDelegate,
  requestDelegate,
  type DelegateEntry,
} from '@/v31/wallet-checkout'
import {
  createDelegateClient,
  type DelegateIntent,
  type DelegatePlan,
  type DelegatePolicy,
  type DelegateReceipt,
  type DelegateState,
} from '../../../packages/agent-client/delegate'
import { CopyValue, language } from '../agents/common'
import { problem, gas, px, odds, usd, utc } from '../v3/format'

export type Execute = (intent: DelegateIntent) => void
const actions: Record<DelegateIntent['action'], [string, string]> = {
  deploy: ['部署授权钱包', 'Deploy agent wallet'],
  faucet: ['领取测试币', 'Claim test tokens'],
  configure: ['设置交易权限', 'Set trading policy'],
  rotate: ['更换代理地址', 'Rotate agent'],
  revoke: ['撤销代理', 'Revoke agent'],
  withdraw: ['转回所有者', 'Return to owner'],
  buy: ['买入', 'Buy'],
  sell: ['卖出', 'Sell'],
  claim: ['领取结算款', 'Claim payout'],
}
export function delegateMessage(error: unknown, en: boolean) {
  const t = language(en)
  const code = error instanceof ServiceError ? error.code : error instanceof Error ? error.message : ''
  switch (code) {
    case 'INVALID_AGENT':
    case 'INVALID_ADDRESS':
    case 'EOA_REQUIRED':
      return t(
        '请使用不同于所有者和合约的独立代理地址。',
        'Use a separate agent EOA, distinct from owner and contracts.',
      )
    case 'NO_POLICY':
    case 'EXPIRED':
    case 'NOT_AUTHORIZED':
    case 'OUT_OF_SCOPE':
      return t(
        '当前账户、市场或方向未获有效授权。',
        'No active permission for this account, market or side.',
      )
    case 'RISK_LIMIT':
    case 'TRADE_LIMIT':
    case 'BUDGET_LIMIT':
    case 'DAILY_LIMIT':
      return t(
        '超过风险或交易限额。请核对已用额度。',
        'Risk or spending limit exceeded. Review used allowances.',
      )
    case 'SLIPPAGE_LIMIT':
    case 'PRICE_LIMIT':
      return t('报价超出授权价格或滑点范围。', 'The quote exceeds the price or slippage limits.')
    case 'WALLET_CHANGED':
    case 'ALREADY_SUBMITTED':
    case 'ALREADY_DEPLOYED':
      return t(
        '钱包状态发生变化或操作已提交。核对本机记录后再继续。',
        'Wallet changed or action already submitted. Inspect local activity.',
      )
    case 'NOT_CLAIMABLE':
      return t('仓位尚不可领取，或已领取。', 'This position is not claimable.')
    case 'RECEIPT_MISMATCH':
    case 'EVENT_MISMATCH':
      return t(
        '无法确认该哈希对应本次操作。请在原签名钱包核对，切勿重复发送。',
        'This hash could not be matched to the reviewed action. Check the signing wallet. Do not resubmit.',
      )
    case 'PENDING':
    case 'RECEIPT_PENDING':
      return t(
        '结果尚未核实。请对照钱包与下方操作记录，切勿重复提交。',
        'Outcome unknown. Check wallet and local activity before another submission.',
      )
    default:
      return problem(error, en)
  }
}

const exactUtc = (seconds: number) =>
  new Date(seconds * 1000).toISOString().slice(0, 19).replace('T', ' ') + ' UTC'

function Allowances({ p, state, en }: { p: DelegatePolicy; state: DelegateState; en: boolean }) {
  const t = language(en)
  const rows = [
    [t('累计买入', 'Total buys'), state.spentMicro, p.budgetMicro],
    [t('当日买入 · UTC', 'Day · UTC'), state.dailySpentMicro, p.dailyMicro],
    [t('风险上限', 'Risk ceiling'), state.riskMicro, p.maxRiskMicro],
  ]
  return (
    <div className="hx-allowances">
      <dt>{t('复核时的额度', 'Allowances at review')} · pxUSDC</dt>
      <dd>
        <table>
          <thead>
            <tr>
              <th scope="col">{t('项目', 'Scope')}</th>
              <th scope="col">{t('已用', 'Used')}</th>
              <th scope="col">{t('上限', 'Limit')}</th>
              <th scope="col">{t('剩余', 'Remaining')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, used, cap]) => {
              const remaining = BigInt(cap) - BigInt(used)
              return (
                <tr key={label}>
                  <th scope="row">{label}</th>
                  <td>{px(used)}</td>
                  <td>{px(cap)}</td>
                  <td>{px(remaining > 0n ? remaining : 0n)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </dd>
    </div>
  )
}
export function PolicyLines({
  p,
  en,
  state,
  agentLabel,
}: {
  p: DelegatePolicy
  en: boolean
  state?: DelegateState
  agentLabel?: string
}) {
  const t = language(en)
  const terms = state ? seriesBySlug(state.slug)?.catalogue : undefined
  const selected = terms?.flatMap((item, index) => {
    const id = index + 1
    const sides = [p.yesIds.includes(id) && 'YES', p.noIds.includes(id) && 'NO'].filter(Boolean)
    return sides.length ? [{ ...item, id, sides: sides.join(' / ') }] : []
  })
  return (
    <>
      <div>
        <dt>{agentLabel ?? t('代理账户', 'Agent')}</dt>
        <dd className="hx-chain-id">{p.agent}</dd>
      </div>
      <div>
        <dt>{t('授权截止', 'Expires')}</dt>
        <dd>{exactUtc(p.expiresAt)}</dd>
      </div>
      <div>
        <dt>YES · ID</dt>
        <dd>{p.yesIds.join(', ') || '—'}</dd>
      </div>
      <div>
        <dt>NO · ID</dt>
        <dd>{p.noIds.join(', ') || '—'}</dd>
      </div>
      {selected?.length ? (
        <div className="hx-grant-terms">
          <dt>{t('授权范围', 'Market scope')}</dt>
          <dd>
            <details>
              <summary>
                {t('核对市场条款', 'Check terms')} · {selected.length}
              </summary>
              {selected.map((m) => (
                <div key={m.id}>
                  <b>
                    #{m.id} · {m.sides} · {m.asset} ≥ {usd(m.targetE8)}
                  </b>
                  <span>{utc(m.closesAt, true)} UTC</span>
                </div>
              ))}
            </details>
          </dd>
        </div>
      ) : null}
      {state ? (
        <Allowances p={p} state={state} en={en} />
      ) : (
        <>
          <div>
            <dt>{t('累计买入上限', 'Total buy cap')}</dt>
            <dd>{px(p.budgetMicro)} pxUSDC</dd>
          </div>
          <div>
            <dt>{t('每日买入上限', 'Daily buy cap')}</dt>
            <dd>{px(p.dailyMicro)} pxUSDC</dd>
          </div>
          <div>
            <dt>{t('风险上限', 'Risk ceiling')}</dt>
            <dd>{px(p.maxRiskMicro)} pxUSDC</dd>
          </div>
        </>
      )}
      <div>
        <dt>{t('每笔买卖上限', 'Per buy or sale')}</dt>
        <dd>{px(p.perTradeMicro)} pxUSDC</dd>
      </div>
      <div>
        <dt>{t('买入最高价', 'Maximum buy price')}</dt>
        <dd>{odds(p.maxBuyBps)}</dd>
      </div>
      <div>
        <dt>{t('卖出最低价', 'Minimum sell price')}</dt>
        <dd>{odds(p.minSellBps)}</dd>
      </div>
      <div>
        <dt>{t('最大滑点', 'Max slippage')}</dt>
        <dd>{odds(p.maxSlippageBps)}</dd>
      </div>
    </>
  )
}

type Facts = { intent: DelegateIntent; plan: DelegatePlan; en: boolean }

export function DelegateFacts({ intent, plan, en }: Facts) {
  const t = language(en)
  const s = plan.state,
    p = s?.policy,
    m = plan.market
  const priorHoldings = s?.positions.filter(
    (row) => !row.claimed && (row.yes !== '0' || row.no !== '0'),
  ).length
  const position = m && s?.positions[m.marketId - 1]
  const managed =
    intent.action === 'configure' || intent.action === 'rotate' || intent.action === 'revoke'
  const delegated = !!p && intent.from === p.agent
  return (
    <>
      {managed && p && intent.action !== 'revoke' && (
        <div>
          <dt>{t('原代理', 'Previous agent')}</dt>
          <dd className="hx-chain-id">{p.agent}</dd>
        </div>
      )}
      {intent.action === 'configure' && (
        <PolicyLines p={intent.policy} en={en} state={s} agentLabel={t('拟授权代理', 'Proposed agent')} />
      )}
      {intent.action === 'rotate' && p && (
        <PolicyLines
          p={{ ...p, agent: intent.agent }}
          en={en}
          state={s}
          agentLabel={t('新代理', 'New agent')}
        />
      )}
      {intent.action === 'revoke' && p && (
        <PolicyLines p={p} en={en} state={s} agentLabel={t('拟撤销代理', 'Agent to revoke')} />
      )}
      {s && (
        <div>
          <dt>{t('复核时余额', 'Balance at review')}</dt>
          <dd>{px(s.balanceMicro)} pxUSDC</dd>
        </div>
      )}
      {s && managed && (
        <div>
          <dt>{t('未领取的持仓', 'Markets held')}</dt>
          <dd>{priorHoldings}</dd>
        </div>
      )}
      {intent.action === 'withdraw' && s && (
        <div>
          <dt>{t('收款所有者', 'Owner receives')}</dt>
          <dd>{s.owner}</dd>
        </div>
      )}
      {m && (
        <>
          <div>
            <dt>{t('市场', 'Market')}</dt>
            <dd>
              #{m.marketId} · {m.asset} ≥ {usd(m.targetE8)}
            </dd>
          </div>
          <div>
            <dt>{t('交易截止', 'Trading closes')}</dt>
            <dd>{utc(m.closesAt, true)} UTC</dd>
          </div>
        </>
      )}
      {intent.action === 'claim' && m && position && (
        <>
          <div>
            <dt>{t('领取前持仓', 'Before claim')}</dt>
            <dd>
              YES × {position.yes} · NO × {position.no}
            </dd>
          </div>
          <div>
            <dt>{t('结算结果', 'Result')}</dt>
            <dd>{m.result === 'VOID' ? t('作废', 'Void') : m.result}</dd>
          </div>
        </>
      )}
      {'side' in intent && (
        <>
          <div>
            <dt>{t('份额', 'Shares')}</dt>
            <dd>
              {intent.side} × {intent.shares}
            </dd>
          </div>
          <div>
            <dt>
              {intent.action === 'buy'
                ? t('最高成本', 'Maximum cost')
                : t('最低回款', 'Minimum proceeds')}
            </dt>
            <dd>{px(intent.limitMicro)} pxUSDC</dd>
          </div>
          <div>
            <dt>{t('订单期限', 'Order deadline')}</dt>
            <dd>{exactUtc(plan.deadline)}</dd>
          </div>
        </>
      )}
      {m && delegated && p && s && (
        <>
          <div>
            <dt>{t('授权截止', 'Delegation expires')}</dt>
            <dd>{exactUtc(p.expiresAt)}</dd>
          </div>
          {'side' in intent && (
            <>
              <div>
                <dt>{t('每笔买卖上限', 'Per buy or sale')}</dt>
                <dd>{px(p.perTradeMicro)} pxUSDC</dd>
              </div>
              <Allowances p={p} state={s} en={en} />
            </>
          )}
        </>
      )}
    </>
  )
}

function reviewNotice(action: DelegateIntent['action'], en: boolean) {
  const t = language(en)
  switch (action) {
    case 'configure':
      return t(
        '新策略替换全部授权，代理可在限额内独立买卖和领取。已用额度与亏损保留。退出登录不会撤销授权。',
        'This replaces the entire policy. The agent can trade and claim within it. Spending and losses carry over. Signing out does not revoke access.',
      )
    case 'rotate':
      return t(
        '换钥上链后，原代理失效，新代理继承相同的授权范围、剩余额度和到期时间。退出登录不会撤销授权。',
        'Once mined, the old agent loses access. The new agent inherits the same scope, remaining allowances and expiry. Signing out does not revoke access.',
      )
    case 'revoke':
      return t(
        '撤销上链后代理权限终止，现有持仓和余额仍在合约钱包中。所有者可自行卖出或领取。撤销前的成交仍然有效。',
        'Once mined, revocation ends agent access. Positions and balances stay in the wallet. The owner can still sell or claim. Earlier trades stand.',
      )
    case 'withdraw':
      return t(
        '仅将测试 pxUSDC 转回所有者。已有授权和持仓不会改变。',
        'Only test pxUSDC returns to the owner. Existing permissions and positions remain unchanged.',
      )
    case 'claim':
      return t(
        '本市场两个方向一起结算。兑付留在授权钱包，零兑付仍会消耗测试 ETH。',
        'Both sides settle together. Payout stays in the agent wallet. A zero payout still costs test ETH.',
      )
    case 'deploy':
      return t(
        '此操作创建合约，没有收款地址。当前签名账户将成为永久所有者。请妥善保存系列和钱包地址。',
        'This creates a contract with no recipient. The signer becomes its permanent owner. Save the series and wallet address.',
      )
    default:
      return t(
        '仅在钱包展示相同的账户、目标与数据时继续。',
        'Continue only if the wallet shows the same account, destination and data.',
      )
  }
}
type Review = {
  intent: DelegateIntent
  plan?: DelegatePlan
  phase: 'prepare' | 'review' | 'preflight' | 'wallet' | 'waiting' | 'done' | 'error'
  error?: string
  hash?: Hash
  receipt?: DelegateReceipt
}
export function useDelegateAction(
  en: boolean,
  slug: string,
  now: number,
  change: (wallet?: Address) => void,
  target?: Address,
) {
  const { session, wallet } = useWallet()
  const t = language(en)
  const [state, set] = useState<Review>()
  const [consent, accept] = useState(false)
  const seq = useRef(0),
    running = useRef(false)
  const reviewing =
    state?.phase === 'prepare' || state?.phase === 'review' || state?.phase === 'preflight'
  const bound = (intent: DelegateIntent) =>
    (intent.action === 'deploy' ? undefined : intent.wallet) === target
  useLayoutEffect(() => {
    // Navigation before the wallet prompt cancels the review. A deployment
    // receipt changes the URL after submission and must stay visible.
    if (!reviewing) return
    const cancel = () => {
      seq.current++
      running.current = false
      set(undefined)
      accept(false)
    }
    window.addEventListener('popstate', cancel)
    window.addEventListener('px:hub', cancel)
    return () => {
      window.removeEventListener('popstate', cancel)
      window.removeEventListener('px:hub', cancel)
    }
  }, [reviewing])
  useLayoutEffect(() => {
    const invalidate = () => {
      seq.current++
      running.current = false
    }
    const cancel = () => {
      invalidate()
      set(undefined)
      accept(false)
    }
    const off = wallet ? watchWallet(wallet.provider, cancel, cancel) : undefined
    return () => {
      invalidate()
      off?.()
    }
  }, [wallet, session, slug])
  const start: Execute = async (intent) => {
    if (
      state ||
      running.current ||
      !session ||
      !wallet ||
      session.chainId !== 84538453 ||
      intent.from !== session.address ||
      !bound(intent)
    )
      return
    running.current = true
    const id = ++seq.current
    set({ phase: 'prepare', intent })
    accept(false)
    try {
      if (delegateEntries(slug, intent.from).some(delegateUnresolved)) throw Error('PENDING')
      const plan = await createDelegateClient(slug).prepare(intent)
      if (seq.current === id) set({ phase: 'review', intent, plan })
    } catch (e) {
      if (seq.current === id) set({ phase: 'error', intent, error: delegateMessage(e, en) })
    } finally {
      if (seq.current === id) running.current = false
    }
  }
  const send = async () => {
    if (!session || !wallet || state?.phase !== 'review' || !state.plan || running.current || !consent)
      return
    const { plan, intent } = state
    if (session.address !== intent.from || now >= plan.expiresAt || !bound(intent)) return
    const n = ++seq.current
    const valid = () => n === seq.current
    let hash: Hash | undefined
    running.current = true
    set({ intent, phase: 'preflight' })
    try {
      const { record, saved } = await requestDelegate(
        slug,
        wallet.provider,
        session,
        intent,
        plan,
        valid,
        () => {
          if (valid()) set({ phase: 'wallet', intent })
        },
      )
      if (!valid()) return
      hash = record.hash
      if (!saved || !hash) throw Error('PENDING')
      set({ phase: 'waiting', intent, hash })
      for (let i = 0; i < 9; i++) {
        await new Promise((r) => setTimeout(r, i ? 2200 : 1000))
        if (!valid()) return
        try {
          const receipt = await reconcileDelegate(slug, record, hash)
          if (valid()) {
            set({ intent, phase: 'done', receipt, hash })
            change(intent.action === 'deploy' ? receipt.wallet : undefined)
          }
          return
        } catch (e) {
          if (!(e instanceof ServiceError) || e.code !== 'RECEIPT_PENDING') throw e
        }
      }
      throw Error('PENDING')
    } catch (e) {
      if (valid()) set({ phase: 'error', error: delegateMessage(e, en), hash, intent })
    } finally {
      if (valid()) running.current = false
    }
  }
  const close = () => {
    seq.current++
    running.current = false
    set(undefined)
    accept(false)
  }
  if (!state) return { start, dialog: null }
  const { intent, phase, plan, receipt, hash } = state
  const seconds = plan ? Math.max(0, Math.ceil(plan.expiresAt - now)) : 0
  const labels = {
    prepare: t('模拟执行', 'Simulating action'),
    review: t('复核交易', 'Review action'),
    preflight: t('复核链上状态', 'Checking on-chain state'),
    wallet: t('等待钱包确认', 'Check your wallet'),
    waiting: t('核验链上回执', 'Verifying receipt'),
    done:
      receipt?.status === 'failed'
        ? t('链上执行失败', 'Transaction reverted')
        : t('链上确认完成', 'Transaction confirmed'),
    error: t('未完成操作', 'Action incomplete'),
  }
  return {
    start,
    dialog: (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) close()
        }}
      >
        <DialogContent className="vx-dialog hx-modal" aria-describedby="delegate-risk">
          <DialogTitle className="vx-dialog-title">
            {phase === 'error' || receipt?.status === 'failed' ? (
              <AlertCircle size={20} />
            ) : phase === 'done' ? (
              <CheckCircle2 size={20} />
            ) : phase === 'review' ? (
              <ShieldCheck size={20} />
            ) : (
              <LoaderCircle className="ax-spin" size={20} />
            )}
            {labels[phase]}
          </DialogTitle>
          <DialogDescription id="delegate-risk">
            Base Vibenet · 84538453 · {t('无现金价值的测试资产', 'Test tokens with no monetary value')}
          </DialogDescription>
          {phase === 'review' && plan && (
            <>
              <dl className="hx-facts">
                <div>
                  <dt>{t('操作', 'Action')}</dt>
                  <dd>{actions[intent.action][Number(en)]}</dd>
                </div>
                <div>
                  <dt>{t('签名账户', 'Signer')}</dt>
                  <dd className="hx-chain-id">{intent.from}</dd>
                </div>
                <div>
                  <dt>{t('系列', 'Series')}</dt>
                  <dd>
                    {slug} · {plan.markets}
                  </dd>
                </div>
                {'wallet' in intent && (
                  <div>
                    <dt>{t('授权钱包', 'Agent wallet')}</dt>
                    <dd className="hx-chain-id">{intent.wallet}</dd>
                  </div>
                )}
                {'expectedNonce' in intent && (
                  <div>
                    <dt>{t('钱包序号', 'Wallet nonce')}</dt>
                    <dd>{intent.expectedNonce}</dd>
                  </div>
                )}
                <DelegateFacts intent={intent} plan={plan} en={en} />
                {plan.amountMicro !== undefined && (
                  <div>
                    <dt>{t('模拟金额', 'Simulated amount')}</dt>
                    <dd>{px(plan.amountMicro)} pxUSDC</dd>
                  </div>
                )}
                <div>
                  <dt>{t('原生币金额', 'Native value')}</dt>
                  <dd>0 ETH</dd>
                </div>
                <div>
                  <dt>{t('网络费估计', 'Estimated gas')}</dt>
                  <dd>{gas(plan.feeWei)} ETH</dd>
                </div>
                <div>
                  <dt>{t('数据摘要', 'Input hash')}</dt>
                  <dd className="hx-chain-id">{plan.inputHash}</dd>
                </div>
              </dl>
              <p>{reviewNotice(intent.action, en)}</p>
              <label className="hx-consent">
                <input type="checkbox" checked={consent} onChange={(e) => accept(e.target.checked)} />
                {t('我已核对上述操作和测试网费用。', 'I reviewed this action and the testnet fee.')}
              </label>
              <button
                className="vx-primary"
                disabled={!seconds || !consent || !bound(intent)}
                onClick={send}
              >
                {seconds && bound(intent)
                  ? t('在钱包中确认', 'Confirm in wallet') + ' · ' + seconds + ' s'
                  : t('复核失效，请关闭后重新核对', 'Review expired. Close and review again.')}
              </button>
            </>
          )}
          {state.error && <p role="alert">{state.error}</p>}
          {hash && (
            <CopyValue en={en} text={hash} title={t('复制交易哈希', 'Copy transaction hash')}>
              {short(hash)}
            </CopyValue>
          )}
          {receipt?.wallet && (
            <p>
              {t('授权钱包', 'Agent wallet')} · {receipt.wallet}
            </p>
          )}
          {receipt && (
            <dl className="hx-facts">
              <ReceiptFacts receipt={receipt} en={en} />
            </dl>
          )}
          {(phase === 'done' || phase === 'error') && (
            <button className="vx-primary" onClick={close}>
              {t('关闭', 'Done')}
            </button>
          )}
          {(phase === 'wallet' || phase === 'waiting') && (
            <p>
              {t(
                '请勿重复发送。关闭窗口后可在本机操作记录中核验。',
                'Do not resubmit. Check local activity if you close this dialog.',
              )}
            </p>
          )}
        </DialogContent>
      </Dialog>
    ),
  }
}

export function useLocalHistory(slug: string, address?: Address) {
  const [data, set] = useState<{ id: string; rows: DelegateEntry[]; failed: boolean }>()
  const id = slug + address
  useEffect(() => {
    if (!address) return
    const sync = () => {
      try {
        set({ id, rows: delegateEntries(slug, address), failed: false })
      } catch {
        set({ id, rows: [], failed: true })
      }
    }
    const timer = setTimeout(sync, 0)
    window.addEventListener('storage', sync)
    window.addEventListener('px:v31:delegate:activity', sync)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('storage', sync)
      window.removeEventListener('px:v31:delegate:activity', sync)
    }
  }, [slug, address, id])
  return data?.id === id ? data : undefined
}

function ReceiptFacts({ receipt, en }: { receipt: DelegateReceipt; en: boolean }) {
  const t = language(en)
  const label =
    receipt.action === 'buy'
      ? t('实际支付', 'Paid')
      : receipt.action === 'withdraw'
        ? t('转回所有者', 'Returned to owner')
        : t('实际收款', 'Received')
  return (
    <>
      {receipt.status === 'confirmed' && receipt.amountMicro !== undefined && (
        <div>
          <dt>{label}</dt>
          <dd>{px(receipt.amountMicro)} pxUSDC</dd>
        </div>
      )}
      <div>
        <dt>{t('收录区块', 'Included in')}</dt>
        <dd>#{receipt.inclusion.height}</dd>
      </div>
      <div>
        <dt>{t('收录时间', 'Included at')}</dt>
        <dd>{exactUtc(receipt.inclusion.time)}</dd>
      </div>
      <div>
        <dt>{t('实际网络费', 'Gas paid')}</dt>
        <dd>{gas(receipt.gasPaidWei)} ETH</dd>
      </div>
    </>
  )
}

// Read-only comparison with the saved request. A fresh receipt can gain
// confirmations, but cannot substitute a different transaction or inclusion.
export function matchesRecordedReceipt(row: DelegateEntry, fresh: DelegateReceipt) {
  const original = row.receipt
  return !!(
    original &&
    row.hash &&
    (row.status === 'confirmed' || row.status === 'failed') &&
    row.hash === original.hash &&
    fresh.hash === row.hash &&
    original.status === row.status &&
    fresh.status === row.status &&
    fresh.from === row.intent.from &&
    fresh.from === original.from &&
    fresh.action === row.intent.action &&
    fresh.action === original.action &&
    fresh.slug === row.plan.slug &&
    fresh.slug === original.slug &&
    fresh.chainId === row.plan.chainId &&
    fresh.chainId === original.chainId &&
    fresh.markets === row.plan.markets &&
    fresh.markets === original.markets &&
    fresh.wallet === original.wallet &&
    (row.intent.action === 'deploy' || fresh.wallet === row.intent.wallet) &&
    fresh.inputHash === row.plan.inputHash &&
    fresh.inputHash === original.inputHash &&
    fresh.amountMicro === original.amountMicro &&
    fresh.gasPaidWei === original.gasPaidWei &&
    fresh.inclusion.height === original.inclusion.height &&
    fresh.inclusion.time === original.inclusion.time &&
    fresh.inclusion.hash === original.inclusion.hash &&
    BigInt(fresh.confirmations) >= BigInt(original.confirmations) &&
    BigInt(fresh.confirmations) >= 2n
  )
}

function HistoryRow({
  row,
  en,
  slug,
  label,
}: {
  row: DelegateEntry
  en: boolean
  slug: string
  label: string
}) {
  const { intent, plan, receipt, hash } = row
  const t = language(en)
  const [open, toggle] = useState(false)
  const [check, update] = useState<
    { status: 'busy' | 'error' } | { status: 'ok'; confirmations: string }
  >()
  const running = useRef(false)
  const wallet = intent.action === 'deploy' ? receipt?.wallet : intent.wallet
  const current = () =>
    delegateEntries(slug, intent.from).some(
      (item) => item.id === row.id && JSON.stringify(item) === JSON.stringify(row),
    )
  async function recheck() {
    if (!receipt || !hash || running.current || delegateUnresolved(row)) return
    running.current = true
    update({ status: 'busy' })
    try {
      if (!current() || !matchesRecordedReceipt(row, receipt)) throw Error('ACTIVITY_CHANGED')
      const fresh = await createDelegateClient(slug).receipt(intent, plan, hash)
      if (!current() || !matchesRecordedReceipt(row, fresh)) throw Error('RECEIPT_MISMATCH')
      update({ status: 'ok', confirmations: fresh.confirmations })
    } catch {
      update({ status: 'error' })
    } finally {
      running.current = false
    }
  }
  return (
    <details className="hx-log" onToggle={(e) => toggle(e.currentTarget.open)}>
      <summary>
        <b>
          {actions[intent.action][Number(en)]}
          {'marketId' in intent && ' · #' + intent.marketId}
          {'side' in intent && ' ' + intent.side + ' × ' + intent.shares}
        </b>
        <span>{label}</span>
      </summary>
      {open && (
        <div className="hx-entry">
          <dl className="hx-facts">
            <div>
              <dt>{t('本机请求', 'Local request')}</dt>
              <dd>{exactUtc(Math.floor(row.time / 1000))}</dd>
            </div>
            <div>
              <dt>{t('系列', 'Series')}</dt>
              <dd>
                {slug} · {plan.chainId}
              </dd>
            </div>
            <div>
              <dt>{t('签名账户', 'Signer')}</dt>
              <dd className="hx-chain-id">{intent.from}</dd>
            </div>
            {wallet && (
              <div>
                <dt>{t('授权钱包', 'Agent wallet')}</dt>
                <dd>{wallet}</dd>
              </div>
            )}
            <DelegateFacts intent={intent} plan={plan} en={en} />
            {!receipt && plan.amountMicro !== undefined && (
              <div>
                <dt>{t('复核时估算', 'Estimate at review')}</dt>
                <dd>{px(plan.amountMicro)} pxUSDC</dd>
              </div>
            )}
            {receipt && <ReceiptFacts receipt={receipt} en={en} />}
          </dl>
          {hash && (
            <div className="hx-entry-hash">
              <code>{hash}</code>
              <CopyValue
                en={en}
                text={hash}
                iconOnly
                title={t('复制交易哈希', 'Copy transaction hash')}
              />
            </div>
          )}
          {receipt && hash && (
            <>
              <button
                type="button"
                className="hx-button"
                disabled={check?.status === 'busy'}
                onClick={recheck}
              >
                <RefreshCw size={14} />
                {check?.status === 'busy'
                  ? t('核验中…', 'Checking…')
                  : t('按原哈希复核', 'Recheck saved hash')}
              </button>
              {check?.status === 'ok' && (
                <p role="status">
                  {t('回执与本机记录一致', 'Receipt matches the saved record')} · {check.confirmations}{' '}
                  {t('个确认', 'confirmations')}
                </p>
              )}
              {check?.status === 'error' && (
                <p role="alert">
                  {t(
                    '未能确认原回执一致。本机记录未更改，请在钱包中核实原交易，切勿重发。',
                    'Could not verify this receipt. The saved record is unchanged. Check the original transaction in your wallet. Do not resubmit.',
                  )}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </details>
  )
}

export function WalletHistory({
  rows,
  en,
  slug,
  now,
  change,
}: {
  rows: DelegateEntry[]
  en: boolean
  slug: string
  now: number
  change: (wallet?: Address) => void
}) {
  const [hash, edit] = useState(''),
    [busy, load] = useState(false),
    [issue, warn] = useState(''),
    [accept, agree] = useState(false)
  const pending = rows.find(delegateUnresolved)
  const t = language(en)
  const attempt = async (remove = false) => {
    if (!pending || busy) return
    load(true)
    warn('')
    try {
      if (remove && accept) await dismissDelegate(slug, pending)
      else {
        const value = hash.trim() || pending.hash
        if (!value || !isHash(value)) throw Error('RECEIPT_MISMATCH')
        const result = await reconcileDelegate(slug, pending, value)
        change(result.action === 'deploy' ? result.wallet : undefined)
      }
      edit('')
      agree(false)
    } catch (e) {
      warn(delegateMessage(e, en))
    } finally {
      load(false)
    }
  }
  const labels = {
    unknown: t('未知', 'Unknown'),
    pending: t('待核验', 'Pending'),
    confirmed: t('已确认', 'Confirmed'),
    failed: t('已回滚', 'Reverted'),
    dismissed: t('已手动解除', 'Dismissed'),
  }
  return (
    <section className="vx-card hx-card hx-explain" id="wallet-history">
      <h2>{t('本机操作记录', 'Local activity')}</h2>
      <p>
        {t(
          '仅显示本机浏览器、当前系列与签名账户保存的最多 64 条请求。展开记录，按原始哈希核验。',
          'Up to 64 requests saved in this browser for the current series and signing account. Expand a record to verify its original hash.',
        )}
      </p>
      {pending && (
        <div className="hx-check">
          <p>
            {t('请先核实原交易，避免重复提交。', 'Verify the original transaction before continuing.')}{' '}
            {pending.hash
              ? t(
                  '留空可检查已保存的哈希。仅在钱包加速后输入同一笔交易的新哈希。',
                  'Leave blank to check the saved hash. Only enter a replacement hash for the same transaction after a wallet speed-up.',
                )
              : t(
                  '请从钱包记录中复制本次请求的哈希。',
                  'Copy the hash for this request from your wallet.',
                )}
          </p>
          <p>
            {t(
              '本机暂时停止提交。已有的链上授权仍遵循原期限，解除本机锁定不会撤销授权。',
              'New submissions are paused here. Existing permissions keep their expiry. Dismissing a local hold does not revoke them.',
            )}
          </p>
          <label className="hx-field">
            {t('交易哈希', 'Transaction hash')}
            <input
              type="text"
              aria-invalid={!!hash.trim() && !isHash(hash.trim())}
              value={hash}
              onChange={(e) => edit(e.target.value)}
              placeholder={pending.hash || '0x…'}
            />
          </label>
          <button
            className="hx-button"
            disabled={busy || !(pending.hash || hash)}
            onClick={() => attempt()}
          >
            {t('复核链上回执', 'Check receipt')}
          </button>
          {pending.status === 'unknown' && now >= pending.time / 1000 + 120 && (
            <>
              <label>
                <input type="checkbox" checked={accept} onChange={(e) => agree(e.target.checked)} />
                {t(
                  '我已在钱包和链上检查，确认没有发出或待处理的交易。',
                  'I checked my wallet and the chain and found no submitted or pending transaction.',
                )}
              </label>
              <button className="hx-button" disabled={busy || !accept} onClick={() => attempt(true)}>
                {t('手动解除本机锁定', 'Dismiss local hold')}
              </button>
            </>
          )}
          {issue && <p role="alert">{issue}</p>}
        </div>
      )}
      {!rows.length && <p>{t('暂无记录。', 'No records yet.')}</p>}
      {rows.map((row) => (
        <HistoryRow
          key={row.id + row.status + row.hash}
          row={row}
          en={en}
          slug={slug}
          label={labels[row.status]}
        />
      ))}
      <p>
        {t(
          '其他账户或设备的请求不会自动同步。跨设备核验须由原操作方使用 SDK、独立保存的原始意图、复核方案及哈希。只凭哈希无法核对授权范围。',
          'Requests from other accounts or devices do not sync. To verify elsewhere, the original operator needs the SDK, the independently saved intent, reviewed plan and hash. A hash alone cannot confirm the approved scope.',
        )}
      </p>
    </section>
  )
}
