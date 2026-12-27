'use client'
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { isAddressEqual } from 'viem/utils'
import {
  CheckCircle2,
  CircleAlert,
  CopyCheck,
  ExternalLink,
  LoaderCircle,
  ShieldCheck,
  Wallet,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { useWallet } from '@/components/wallet'
import { WalletPaused } from '../wallet-paused'
import { friendlyError, short, watchWallet, type Provider, type Session } from '@/web3/client'
import { vibenet } from '@/eth/deployment'
import { feeProjection } from '@/eth/fees'
import { type Action } from '@/agents/protocol'
import {
  type RequestOrder,
  type Review,
  type Receipt,
  type RecordItem,
  prepareOrder,
  sendReviewed,
  reconcile,
  journal,
} from '@/eth/checkout'
import { CopyValue, language, pathPrefix } from './common'
import { number, price, products } from './products'

export const terminalLink = (path: string, en: boolean, more = '') =>
  pathPrefix + path + '?lang=' + (en ? 'en' : 'zh') + more
export const receiptLink = (hash: string, en: boolean) =>
  terminalLink('/web3/receipts/', en, '&hash=' + encodeURIComponent(hash))
export function verb(action: Action, en: boolean) {
  return {
    buy: ['买入', 'Buy'],
    sell: ['卖出', 'Sell'],
    claim: ['领取结算款', 'Claim payout'],
    claimLiquidity: ['取回流动性', 'Claim liquidity'],
    openRound: ['注资开新一轮', 'Fund next round'],
    settleRound: ['结算本轮', 'Settle round'],
  }[action][+en]
}
export function problem(e: unknown, en: boolean) {
  const t = language(en)
  const reason = e instanceof Error ? ('code' in e ? e.code : e.message) : ''
  switch (reason) {
    case 'INSUFFICIENT_BALANCE':
      return t(
        '测试 ETH 不足，请为订单及网络费留足余额。',
        'Insufficient test ETH. Leave enough for network fees.',
      )
    case 'INSUFFICIENT_SHARES':
      return t(
        '该方向的可售份额不足，请检查持仓。',
        'Insufficient shares on this side. Check your positions.',
      )
    case 'QUOTE_CHANGED':
    case 'NONCE_CHANGED':
    case 'GAS_CHANGED':
      return t(
        '报价、费用或订单序号已变动，请刷新后重新核对。',
        'Price, fees or order nonce changed. Refresh before reviewing again.',
      )
    case 'EXPIRED':
    case 'MARKET_CLOSED':
      return t(
        '报价已过期或市场到期，请刷新后重试。',
        'Quote expired or round closed. Refresh and try again.',
      )
    case 'REJECTED':
      return t('你已在钱包中取消交易。', 'Request cancelled in your wallet.')
    case 'PENDING':
    case 'UNKNOWN_SEND':
    case 'IN_PROGRESS':
      return t(
        '还有一笔钱包请求尚未核实。请先核对钱包记录，在持仓页处理待核验交易。',
        'A wallet request is unresolved. Check your wallet and reconcile it in Portfolio before continuing.',
      )
    case 'LOCK_UNAVAILABLE':
      return t(
        '浏览器不支持跨标签页锁。请用支持 Web Locks 的新版钱包浏览器。',
        'This browser lacks Web Locks. Use a current wallet browser.',
      )
    case 'STORAGE':
      return t(
        '无法安全保存交易记录，请检查浏览器站点存储权限。',
        'Could not persist the order. Check browser storage permissions.',
      )
    case 'WRONG_NETWORK':
      return t('请用 Base Vibenet 登录。', 'Sign in on Base Vibenet.')
    case 'INVALID_HASH':
      return t(
        '请输入以 0x 开头的 64 位十六进制交易哈希。',
        'Enter a 0x-prefixed, 64-digit hexadecimal transaction hash.',
      )
    case 'RPC_UNAVAILABLE':
    case 'SERVICE_UNAVAILABLE':
      return t(
        '暂时无法读取链上数据，请稍后重新查询。不要重复发起交易。',
        'Chain data is unavailable. Check again later. Do not resend the transaction.',
      )
    case 'UNVERIFIED_RECEIPT':
      return t(
        '回执与合约事件无法核对，请保留交易哈希并在钱包中确认。',
        'The receipt could not be matched to the contract events. Keep the hash and check your wallet.',
      )
    case 'UNKNOWN_RECEIPT':
      return t(
        '尚未查到已打包交易，请核对哈希，等待出块后再次查询。',
        'No mined transaction yet. Check the hash and retry after another block.',
      )
    case 'DUPLICATE_HASH':
    case 'INTENT_MISMATCH':
      return t(
        '交易与本地确认的指令不符，请在钱包中核查。',
        'The receipt differs from the reviewed request. Check your wallet.',
      )
    case 'NOT_CLAIMABLE':
    case 'NOT_SETTLEABLE':
    case 'ROUND_ACTIVE':
      return t('本轮暂不满足操作条件，请刷新链上状态。', 'Round state changed. Refresh the latest block.')
    case 'account':
    case 'expired':
    case 'chain':
    case 'changedSession':
    case 'walletTimeout':
      return friendlyError(e, t)
    default:
      return t(
        '暂时无法独立核实链上数据，请检查网络并刷新。',
        'Could not independently verify the chain. Check your connection and refresh.',
      )
  }
}

const Checkout = createContext<{ start: (order: RequestOrder) => void; busy: boolean; updated: number }>({
  start: () => {},
  busy: true,
  updated: 0,
})
export const useOrders = () => useContext(Checkout)
export function OrderButton({
  order,
  en,
  children,
  subtle = false,
}: {
  order?: RequestOrder
  en: boolean
  children?: ReactNode
  subtle?: boolean
}) {
  const t = language(en)
  const { start, busy } = useOrders()
  const { session, wallet, show, ready, stage, blocked } = useWallet()
  const connected = session?.chainId === vibenet.chain && wallet
  if (blocked) return <WalletPaused en={en} />
  return (
    <button
      className={subtle ? 'ax-secondary' : 'ax-primary'}
      disabled={!order || !ready || !!stage || busy}
      onClick={() => {
        if (!connected) show(vibenet.chain)
        else if (order) start(order)
      }}
    >
      {connected ? <ShieldCheck size={16} /> : <Wallet size={16} />}
      {!ready
        ? t('连接中', 'Connecting')
        : !connected
          ? t('用钱包登录', 'Wallet sign-in')
          : children || t('核对订单', 'Review order')}
    </button>
  )
}

type Progress = 'preview' | 'review' | 'sign' | 'wallet' | 'check' | 'sent' | 'error'
type State = {
  step: Progress
  order: RequestOrder
  review?: Review
  error?: string
  record?: RecordItem
  receipt?: Receipt
}
export function OrderProvider({ children, en }: { children: ReactNode; en: boolean }) {
  const { wallet, session } = useWallet()
  const [state, set] = useState<State>()
  const [updated, notify] = useState(0)
  const [accepted, accept] = useState(false)
  const [remaining, count] = useState(0)
  const running = useRef(false)
  const serial = useRef(0)
  const t = language(en)
  const review = state?.review
  const step = state?.step
  const locked = step === 'sign'
  const token = useRef<
    { provider: Provider; session: Session; sent: boolean; order: RequestOrder } | undefined
  >(undefined)
  const provider = wallet?.provider
  const expires = session?.expiresAt
  const connected = session?.address
  const chain = session?.chainId
  useLayoutEffect(() => {
    if (!provider) return
    const invalidate = () => {
      const active = token.current
      if (!active || active.sent || active.provider !== provider) return
      token.current = undefined
      running.current = false
      const ticket = ++serial.current
      queueMicrotask(() => {
        if (serial.current !== ticket) return
        accept(false)
        set({ step: 'error', order: active.order, error: problem(Error('changedSession'), en) })
      })
    }
    const unwatch = watchWallet(provider, invalidate, invalidate)
    return () => {
      unwatch()
      invalidate()
    }
  }, [provider, connected, expires, chain, en])
  const current = !!(
    review &&
    session &&
    wallet &&
    session.chainId === vibenet.chain &&
    isAddressEqual(session.address, review.signer.address) &&
    session.expiresAt === review.signer.expiresAt
  )
  useEffect(() => {
    if (!review || step !== 'review') return
    const timer = setInterval(
      () => count(Math.max(0, Math.ceil((review.expires - Date.now()) / 1000))),
      500,
    )
    return () => clearInterval(timer)
  }, [review, step])
  const start = async (order: RequestOrder) => {
    if (!session || !wallet || running.current) return
    running.current = true
    token.current = { provider: wallet.provider, session, sent: false, order }
    const id = ++serial.current
    set({ step: 'preview', order })
    accept(false)
    try {
      if (journal(session.address).some((r) => r.status === 'unknown' || r.status === 'pending'))
        throw Error('PENDING')
      const preview = await prepareOrder(session, order)
      if (serial.current === id) {
        count(Math.ceil((preview.expires - Date.now()) / 1000))
        set({ step: 'review', order, review: preview })
      }
    } catch (error) {
      if (serial.current === id) set({ step: 'error', order, error: problem(error, en) })
    } finally {
      if (serial.current === id) running.current = false
    }
  }
  const submit = async () => {
    if (step !== 'review' || !review || !current || !wallet || !remaining || running.current || !accepted)
      return
    const id = ++serial.current
    running.current = true
    const { order } = state
    set({ step: 'sign', review, order })
    try {
      const permitted = () => {
        const active = token.current
        return !!(
          active &&
          serial.current === id &&
          !active.sent &&
          active.provider === wallet.provider &&
          active.session === review.signer &&
          active.order === order
        )
      }
      const { record, saved } = await sendReviewed(wallet.provider, review, permitted, () => {
        if (token.current) token.current.sent = true
        if (serial.current === id) set({ step: 'wallet', review, order })
      })
      if (serial.current !== id) return
      set({ step: 'check', order, record })
      if (saved) {
        for (const delay of [700, 2000, 3500]) {
          await new Promise((resolve) => setTimeout(resolve, delay))
          if (serial.current !== id) return
          try {
            const receipt = await reconcile(review.signer.address, record)
            notify((n) => n + 1)
            if (serial.current === id) set({ step: 'sent', order, record, receipt })
            return
          } catch (e) {
            if (serial.current !== id) return
            const why = e instanceof Error ? ('code' in e ? e.code : e.message) : ''
            if (why !== 'UNKNOWN_RECEIPT' && why !== 'RPC_UNAVAILABLE' && why !== 'NETWORK_ERROR') {
              set({ step: 'error', order, record, error: problem(e, en) })
              return
            }
          }
        }
      }
      if (serial.current === id)
        set({
          step: 'sent',
          order,
          record,
          error: saved
            ? undefined
            : t(
                '本地存储写入失败，请复制哈希，在持仓页手动核验。',
                'Storage failed. Copy the hash and reconcile it in Portfolio.',
              ),
        })
    } catch (error) {
      if (serial.current === id) set({ step: 'error', order, error: problem(error, en) })
    } finally {
      if (serial.current === id) running.current = false
    }
  }
  const close = () => {
    if (locked) return
    serial.current++
    token.current = undefined
    running.current = false
    set(undefined)
  }
  const intent = review?.intent
  const result = state?.receipt
  const hash = state?.record?.hash
  const costs = review
    ? feeProjection(review.intent, BigInt(review.plan.simulationResult), review.gasWei)
    : undefined
  const net = costs?.winNetBeforeClaimWei ?? costs?.proceedsAfterFeeWei
  const product = review ? products[review.kind - 1] : undefined
  const title =
    step === 'error'
      ? t('交易提示', 'Order update')
      : step === 'sent'
        ? result?.status === 'confirmed'
          ? t('交易已核验', 'Transaction verified')
          : result?.status === 'failed'
            ? t('交易已回滚', 'Transaction reverted')
            : t('等待链上确认', 'Awaiting confirmation')
        : step === 'check'
          ? t('核对链上回执', 'Checking receipt')
          : step === 'sign'
            ? t('复核订单', 'Rechecking order')
            : step === 'wallet'
              ? t('请在钱包中确认', 'Confirm in wallet')
              : t('核对订单', 'Review order')
  return (
    <Checkout.Provider value={{ start, busy: !!state, updated }}>
      {children}
      <Dialog
        open={!!state}
        onOpenChange={(open) => {
          if (!open) close()
        }}
      >
        <DialogContent
          className="et-dialog"
          showCloseButton={false}
          onEscapeKeyDown={(e) => {
            if (locked) e.preventDefault()
          }}
          onPointerDownOutside={(e) => {
            if (locked) e.preventDefault()
          }}
          lang={en ? 'en' : 'zh-CN'}
        >
          <div className="ax-row">
            <DialogTitle>{title}</DialogTitle>
            {!locked && (
              <button className="ax-icon" aria-label={t('关闭', 'Close')} onClick={close}>
                <X size={18} />
              </button>
            )}
          </div>
          <DialogDescription>
            Base Vibenet · {vibenet.chain} · {t('仅限测试 ETH', 'Test ETH only')}
          </DialogDescription>
          {step === 'preview' && (
            <div role="status" className="et-message">
              <LoaderCircle className="ax-spin" size={20} />
              {t('正在验证合约、余额与执行结果…', 'Verifying contract, balance and execution…')}
            </div>
          )}
          {state?.error && (
            <div role="alert" className="et-message ax-bad">
              <CircleAlert size={20} />
              {state.error}
            </div>
          )}
          {review && intent && product && (
            <>
              <div className="et-preview">
                <div>
                  {verb(intent.action, en)}{' '}
                  {'side' in intent ? (
                    <span className={intent.side === 'YES' ? 'ax-ok' : 'ax-bad'}>
                      {number(intent.shares)} {intent.side}
                    </span>
                  ) : null}
                </div>
                <p>
                  {'marketId' in intent ? '#' + intent.marketId + ' · ' : ''}
                  {en ? product.en : product.zh}
                </p>
              </div>
              <dl className="ax-calcs">
                {'side' in intent ? (
                  <>
                    <div>
                      <dt>{t('当前报价', 'Quote')}</dt>
                      <dd>{price(intent.expectedWei)} ETH</dd>
                    </div>
                    <div>
                      <dt>
                        {intent.action === 'buy'
                          ? t('最高支出', 'Max sent')
                          : t('最低收回', 'Min received')}
                      </dt>
                      <dd>{price(intent.limitWei)} ETH</dd>
                    </div>
                    <div>
                      <dt>{t('订单序号', 'Order nonce')}</dt>
                      <dd>{intent.expectedNonce}</dd>
                    </div>
                    <div>
                      <dt>{t('合约截止', 'Deadline')}</dt>
                      <dd>{review.plan.quote?.expiresAt.slice(11, 19)} UTC</dd>
                    </div>
                  </>
                ) : intent.action === 'openRound' ? (
                  <div>
                    <dt>{t('投入流动性', 'Liquidity deposit')}</dt>
                    <dd>0.01 ETH</dd>
                  </div>
                ) : intent.action === 'settleRound' ? (
                  <div>
                    <dt>{t('预计结果', 'Expected outcome')}</dt>
                    <dd>{review.plan.simulationResult === '1' ? 'YES' : 'NO'}</dd>
                  </div>
                ) : (
                  <div>
                    <dt>{t('预计领取', 'Est. payout')}</dt>
                    <dd>{price(review.plan.simulationResult)} ETH</dd>
                  </div>
                )}
                <div>
                  <dt>{t('网络费估算', 'Est. gas fee')}</dt>
                  <dd>{price(review.gasWei)} ETH</dd>
                </div>
                {BigInt(review.plan.transaction.value) > 0n && (
                  <div>
                    <dt>{t('发送额与预估费合计', 'Value + est. gas')}</dt>
                    <dd>{price(BigInt(review.plan.transaction.value) + review.gasWei)} ETH</dd>
                  </div>
                )}
                {net != null && (
                  <div>
                    <dt>
                      {intent.action === 'buy'
                        ? t('命中净收益预估', 'Win net before claim')
                        : t('扣费后预计到账', 'Net proceeds')}
                    </dt>
                    <dd className={BigInt(net) > 0n ? 'ax-ok' : 'ax-bad'}>
                      {BigInt(net) > 0n ? '+' : ''}
                      {price(net)} ETH
                    </dd>
                  </div>
                )}
              </dl>
              {net != null && BigInt(net) <= 0n && (
                <div className="et-fee-risk">
                  <CircleAlert size={15} />
                  {t('预计网络费可能抵消这笔交易的收益。', 'Estimated gas could outweigh the proceeds.')}
                </div>
              )}
              <div className="et-target">
                <span>{t('签名账户', 'From')}</span>
                <code>{intent.from}</code>
                <span>{t('合约', 'Contract')}</span>
                <code>{vibenet.address}</code>
              </div>
              <details>
                <summary>
                  {t('校验交易数据', 'Inspect calldata')} · {intent.action}()
                </summary>
                <code>{review.plan.transaction.data}</code>
                <p>Keccak-256</p>
                <code>{review.plan.inputHash}</code>
              </details>
              <p className="et-detail">
                {intent.action === 'buy'
                  ? t(
                      '钱包发送最高支出，差额在同一笔交易内退回。',
                      'The wallet sends the maximum. Any difference is refunded in the same transaction.',
                    )
                  : intent.action === 'openRound'
                    ? t(
                        '资金锁定到结算，可能损失全部投入。',
                        'Funds stay locked until settlement. The entire deposit is at risk.',
                      )
                    : t(
                        '仅支付网络费，款项由合约直接发送至签名地址。',
                        'No ETH deposit. The contract sends any proceeds to the signer.',
                      )}{' '}
                {t(
                  '按限价估算，未含后续领取费用及可能的 L1 费用。请在钱包中核实最终费用。',
                  'At your limit, before claim or possible L1 fees. Check final fees in your wallet.',
                )}
              </p>
              {step === 'review' && current && remaining > 0 ? (
                <>
                  <label className="et-consent">
                    <input
                      type="checkbox"
                      checked={accepted}
                      onChange={(e) => accept(e.target.checked)}
                    />
                    {t(
                      '已核对地址、网络和金额，仅使用开发网资产。',
                      'I verified the addresses, network and amounts. Test funds only.',
                    )}
                  </label>
                  <Button onClick={submit} size="lg" disabled={!accepted} className="et-send">
                    <Wallet size={17} />
                    {t('提交到钱包', 'Send to wallet')} · {remaining}s
                  </Button>
                </>
              ) : step === 'sign' ? (
                <div role="status" className="et-message">
                  <LoaderCircle className="ax-spin" size={20} />
                  {t('正在复核账户、合约与价格…', 'Checking your account, contract and price…')}
                </div>
              ) : step === 'wallet' ? (
                <>
                  <div role="status" className="et-message">
                    <LoaderCircle className="ax-spin" size={20} />
                    {t(
                      '请在钱包中确认或拒绝。关闭此窗口不会撤销请求，请勿重复提交。',
                      'Approve or reject in your wallet. Closing this window will not cancel the request. Do not resubmit.',
                    )}
                  </div>
                  <Button variant="outline" onClick={close}>
                    {t('隐藏窗口', 'Hide window')}
                  </Button>
                </>
              ) : (
                <div role="alert" className="ax-bad">
                  {t(
                    '订单已过期或账户已变化，请关闭并重新核价。',
                    'Review expired or account changed. Close and get a fresh quote.',
                  )}
                </div>
              )}
            </>
          )}
          {hash && (
            <>
              {step !== 'error' && (
                <div className="et-message" role="status">
                  {result?.status === 'confirmed' ? (
                    <CheckCircle2 className="ax-ok" size={19} />
                  ) : result ? (
                    <CircleAlert className="ax-bad" size={19} />
                  ) : step === 'check' ? (
                    <LoaderCircle size={19} className="ax-spin" />
                  ) : (
                    <CopyCheck size={19} />
                  )}
                  <span>
                    {result ? (
                      <>
                        {verb(result.action, en)} · #{result.marketId || '—'}{' '}
                        {result.amountWei !== undefined && ' · ' + price(result.amountWei) + ' ETH'}
                      </>
                    ) : (
                      t(
                        '钱包已返回交易哈希，确认前请勿重复提交。',
                        'Wallet returned a hash. Do not resubmit while confirmation is pending.',
                      )
                    )}
                  </span>
                </div>
              )}
              <div className="et-hash">
                <code>{hash}</code>
                <CopyValue iconOnly en={en} text={hash} />
              </div>
              <a href={receiptLink(hash, en)} className="ax-secondary">
                {t('查看链上回执', 'Inspect receipt')} <ExternalLink size={14} />
              </a>
            </>
          )}
          {(step === 'error' || step === 'sent') && (
            <div className="ax-row">
              <a className="et-link" href={terminalLink('/portfolio/', en)}>
                {t('持仓与待核验记录', 'Portfolio & pending orders')}
              </a>
              <Button variant="outline" onClick={close}>
                {t('完成', 'Done')}
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </Checkout.Provider>
  )
}

export function AccountLine({ en }: { en: boolean }) {
  const { session } = useWallet()
  const t = language(en)
  return (
    <div className="et-account-line">
      {session ? (
        <span>
          <Wallet size={15} />
          {short(session.address)}
          <CopyValue
            title={t('复制签名地址', 'Copy signer address')}
            text={session.address}
            iconOnly
            en={en}
          />
        </span>
      ) : (
        <span>
          <ShieldCheck size={15} />
          {t('由你的钱包签名', 'Signed by your wallet')}
        </span>
      )}
      <a href="https://chain.base.org/" target="_blank" rel="noreferrer">
        {t('获取测试 ETH', 'Get test ETH')}
        <ExternalLink size={13} />
      </a>
    </div>
  )
}
