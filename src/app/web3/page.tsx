'use client'

import { useState, useRef, useEffect, useCallback } from 'react'
import { useSearchParams } from 'next/navigation'
import { getAddress, isAddress, type Address } from 'viem'
import {
  ShieldCheck,
  CircleHelp,
  Box,
  Settings2,
  Plus,
  RefreshCw,
  ChevronRight,
  Link2,
  WalletCards,
  Fuel,
  ArrowUpRight,
  CircleAlert,
  CheckCircle2,
  LoaderCircle,
  FileCode2,
  EyeOff,
  Eye,
} from 'lucide-react'
import { toast } from 'sonner'
import { useX } from '@/components/exchange'
import { useWallet, NetworkPicker } from '@/components/wallet'
import { Button } from '@/components/ui/button'
import { Empty, Modal } from '@/components/common'
import { Contracts, GasDialog, NewMarket } from '@/components/onchain/contracts'
import { History } from '@/components/onchain/activity'
import { Depth } from '@/components/onchain/depth'
import { Ticket, Review } from '@/components/onchain/order'
import { MarketRows, Rounds, Rules, Positions, Pagination } from '@/components/onchain/markets'
import { DeskContext, Explorer, actionName, px, type Desk } from '@/components/onchain/shared'
import { defaultChain, networks, type NetworkId } from '@/web3/networks'
import { preset } from '@/web3/deployment'
import { friendlyError, short } from '@/web3/client'
import {
  loadSnapshot,
  confirm,
  send,
  journal,
  record,
  conflicting,
  pageSize,
  type Snapshot,
  type Pending,
  type Request,
} from '@/web3/chain'
import './market.css'

function storageKey(id: NetworkId) {
  return 'predictx.contract.v1.' + id
}
function lastContract(id: NetworkId) {
  try {
    const value = localStorage.getItem(storageKey(id))
    if (value && isAddress(value)) return getAddress(value)
  } catch {}
  return preset[id]
}
type View = 'markets' | 'holdings' | 'activity'
export default function Web3() {
  const { session, ready, prefer } = useWallet()
  const { t } = useX()
  const query = useSearchParams()
  const [choice, setChoice] = useState<{ net: NetworkId; session?: number }>()
  const net =
    choice && choice.session === session?.expiresAt ? choice.net : session?.chainId || defaultChain
  useEffect(() => {
    prefer(net)
  }, [net, prefer])
  const tab = query.get('view')
  return (
    <div className="web3">
      <div className="chain-heading">
        <h1>
          {t('链上市场', 'On-chain markets')}
          <span>{t('测试网', 'Testnet')}</span>
        </h1>
        <NetworkPicker id={net} change={(n) => setChoice({ net: n, session: session?.expiresAt })} />
      </div>
      {ready ? (
        <Network
          key={net + ':' + session?.expiresAt}
          net={net}
          initial={tab === 'holdings' || tab === 'activity' ? tab : 'markets'}
        />
      ) : (
        <Loading />
      )}
    </div>
  )
}
function Network({ net, initial }: { net: NetworkId; initial: View }) {
  const [address, select] = useState<Address | undefined>(() => lastContract(net))
  const setContract = (next?: Address) => {
    try {
      if (next) localStorage.setItem(storageKey(net), next)
      else localStorage.removeItem(storageKey(net))
    } catch {}
    select(next)
  }
  return (
    <Terminal
      key={address ?? 'empty'}
      net={net}
      address={address}
      initial={initial}
      setContract={setContract}
    />
  )
}

type Popup = 'contracts' | 'create' | 'gas' | 'help' | null
function Terminal({
  net,
  address,
  initial,
  setContract,
}: {
  net: NetworkId
  address?: Address
  initial: View
  setContract: Desk['setContract']
}) {
  const { session: active, wallet, show } = useWallet()
  const { t, hidden, toggleHidden } = useX()
  const session = active?.chainId === net ? active : undefined
  const signer = session?.address
  const readyToSign = !!wallet && !!session
  const [snapshot, update] = useState<Snapshot>(),
    [error, fault] = useState<unknown>()
  const [loading, load] = useState(!!address)
  const [page, setPage] = useState(0)
  const [view, tab] = useState<View>(initial)
  const [overlay, dialog] = useState<Popup>(null)
  const [selection, select] = useState({
    market: 0n,
    yes: true,
    sell: false,
    version: 0,
    shares: undefined as string | undefined,
  })
  const [reviewing, review] = useState<Request | null>(null),
    [problem, warn] = useState('')
  const [stage, wait] = useState<'wallet' | 'pending' | ''>('')
  const [history, entries] = useState<Pending[]>(() => (signer ? journal(net, signer) : []))
  const [checking, check] = useState('')
  const [notification, note] = useState<Pending>()
  const seq = useRef(0),
    lock = useRef(false),
    running = useRef(true)
  const [clock, tickClock] = useState(0)
  const [stamp, observed] = useState({ height: -1n, at: 0, received: 0 })
  const inFlight = useRef(false)
  const invalidate = useCallback(() => {
    running.current = false
    inFlight.current = false
    seq.current += 1
  }, [])
  const refresh = useCallback(async () => {
    if (!address || !running.current) return
    const count = ++seq.current
    inFlight.current = true
    load(true)
    try {
      const result = await loadSnapshot(net, address, signer, page)
      if (count === seq.current) {
        const received = Date.now()
        observed((last) => ({
          height: result.height,
          at: last.height === result.height ? last.at : received,
          received,
        }))
        tickClock(received)
        update(result)
        fault(undefined)
      }
    } catch (err) {
      if (count === seq.current) fault(err)
    } finally {
      if (count === seq.current) {
        inFlight.current = false
        load(false)
      }
    }
  }, [address, net, signer, page])
  useEffect(() => {
    running.current = true
    void Promise.resolve().then(refresh)
    const sync = () => {
      if (signer) entries(journal(net, signer))
    }
    const tick = () => {
      if (!document.hidden && !lock.current && !inFlight.current) {
        sync()
        void refresh()
      }
    }
    const timer = setInterval(() => {
      if (!document.hidden) tickClock(Date.now())
    }, 1000)
    const id = setInterval(tick, 24000)
    document.addEventListener('visibilitychange', tick)
    window.addEventListener('storage', sync)
    return () => {
      invalidate()
      clearInterval(timer)
      clearInterval(id)
      document.removeEventListener('visibilitychange', tick)
      window.removeEventListener('storage', sync)
    }
  }, [refresh, net, signer, invalidate])
  const now = snapshot ? snapshot.time + BigInt(Math.max(0, Math.floor((clock - stamp.at) / 1000))) : 0n
  const stale =
    !!error ||
    (!!snapshot && (clock - stamp.received > 75000 || (net !== 31337 && clock - stamp.at > 75000)))
  const owner = !!snapshot && session?.address === snapshot.owner
  const selected =
    snapshot?.markets.find((m) => m.id === selection.market) ??
    snapshot?.markets.find((m) => m.kind === 1n && !m.result) ??
    snapshot?.markets[0]
  const busy = !!stage || !!checking
  const pending = history.find((h) => h.status === 'pending')
  const connect = () => {
    dialog(null)
    show(net)
  }
  function pick(market: bigint, yes = true, sell = false, shares?: string) {
    select((old) => ({ market, yes, sell, shares, version: old.version + 1 }))
    tab('markets')
    requestAnimationFrame(() => {
      if (window.innerWidth <= 830)
        document.getElementById('chain-ticket')?.scrollIntoView({ block: 'start', behavior: 'instant' })
    })
  }
  const showReview = (request: Request) => {
    if (busy || lock.current) return
    if (!readyToSign) {
      connect()
      return
    }
    const previous = conflicting(history, request, address, now)
    if (previous) {
      note(previous)
      tab('activity')
      toast.message(t('请先核对已有交易的回执', 'Check the pending receipt first'))
      return
    }
    note(undefined)
    warn('')
    review(request)
  }
  function log(item: Pending) {
    const updated = record(item)
    if (running.current) {
      entries(updated)
      note(item)
    }
  }
  async function complete(sent: Pending, timeout?: number) {
    const result = await confirm(sent, timeout)
    log(result)
    if (!running.current) return
    if (result.status === 'failed') {
      toast.error(t('交易已回滚', 'Transaction reverted'))
      void refresh()
      return
    }
    toast.success(actionName(result.type, t) + ' · ' + t('链上已确认', 'Confirmed'))
    if (result.deployed) {
      setContract(result.deployed)
      return
    }
    if (
      (result.type === 'createMarket' || result.type === 'openRound') &&
      result.market &&
      result.contract === address
    ) {
      if (page !== 0) {
        update(undefined)
        setPage(0)
      }
      select((s) => ({
        market: BigInt(result.market!),
        yes: true,
        sell: false,
        version: s.version + 1,
        shares: undefined,
      }))
      tab('markets')
    }
    await refresh()
  }
  async function submit() {
    const action = reviewing
    if (!action || lock.current || !wallet || !session || (stale && action.type !== 'deploy')) return
    lock.current = true
    wait('wallet')
    warn('')
    let sent: Pending | undefined
    try {
      const broadcast = async () => {
        if (!running.current) throw Error('expired')
        if (conflicting([...history, ...journal(net, session.address)], action, address, now))
          throw Error('pending')
        const submitted = await send(wallet.provider, session, address, action)
        log(submitted)
        return submitted
      }
      sent = navigator.locks
        ? await navigator.locks.request(
            'predictx.submit.' + net + '.' + session.address,
            { ifAvailable: true },
            async (acquired) => {
              if (!acquired) throw Error('pending')
              return broadcast()
            },
          )
        : await broadcast()
      review(null)
      wait('pending')
      await complete(sent)
    } catch (e) {
      if (sent)
        toast.message(
          t(
            '已发送，尚未确认。请查询回执，勿重复提交。',
            'Submitted. Check the receipt before sending again.',
          ),
        )
      else if (e instanceof Error && e.message === 'pending')
        warn(
          t(
            '此钱包已有待处理的请求，请先检查钱包和交易记录。',
            'Another request is pending. Check your wallet and activity.',
          ),
        )
      else warn(friendlyError(e, t))
    } finally {
      lock.current = false
      wait('')
    }
  }
  async function recheck(item: Pending) {
    if (lock.current) return
    lock.current = true
    check(item.hash)
    try {
      await complete(item, 10000)
    } catch {
      toast.message(t('尚未确认，请稍后查询。', 'Receipt unavailable. Check again later.'))
    } finally {
      check('')
      lock.current = false
    }
  }
  const desk: Desk = {
    net,
    address,
    session,
    readyToSign,
    snapshot,
    stale,
    busy,
    now,
    connect,
    review: showReview,
    setContract,
    refresh,
    history,
    recheck,
    checking,
    pick,
    selectContract: () => dialog('contracts'),
  }
  const item = (notification ? history.find((h) => h.hash === notification.hash) : undefined) ?? pending
  const count = snapshot ? Number((snapshot.total + pageSize - 1n) / pageSize) : 0
  const toolbar = (
    <section className="chain-account panel">
      <div className="chain-user">
        <span className="wallet-glyph">
          <WalletCards size={22} />
        </span>
        <div>
          <small>{t('钱包账户', 'Wallet')}</small>
          {session ? (
            <button onClick={() => show(net, true)}>
              {short(session.address)} <ChevronRight size={14} />
            </button>
          ) : (
            <button className="chain-link" onClick={connect}>
              {active ? t('切换登录网络', 'Switch network') : t('连接钱包', 'Connect wallet')}{' '}
              <ArrowUpRight size={14} />
            </button>
          )}
        </div>
      </div>
      <div className="chain-credits">
        <div>
          <small>
            {t('可用测试积分', 'Test balance')}{' '}
            <button onClick={toggleHidden} aria-label={t('切换余额可见性', 'Toggle balances')}>
              {hidden ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </small>
          <strong>
            {hidden ? '••••' : snapshot?.account ? px(snapshot.account.balance) : '—'} <span>PX</span>
          </strong>
        </div>
        {readyToSign && snapshot?.account && !snapshot.account.funded && !stale && (
          <button className="credit-get" disabled={busy} onClick={() => showReview({ type: 'faucet' })}>
            {t('领取 PX', 'Get PX')}
          </button>
        )}
      </div>
      <div className="chain-contract">
        <small>
          {snapshot && !stale ? (
            <>
              <ShieldCheck size={14} />
              {t('已核验合约', 'Verified code')}
            </>
          ) : (
            t('市场合约', 'Contract')
          )}
        </small>
        <button onClick={() => dialog('contracts')}>
          {address ? short(address) : t('导入或部署', 'Import or deploy')}
          <Settings2 size={15} />
        </button>
      </div>
      <div className="chain-tools">
        <button onClick={() => dialog('gas')}>
          <Fuel size={16} />
          {t('测试币', 'Test gas')}
        </button>
        <button onClick={() => dialog('help')}>
          <CircleHelp size={16} />
          {t('指南', 'Guide')}
        </button>
      </div>
    </section>
  )
  return (
    <DeskContext.Provider value={desk}>
      {toolbar}
      {item && (
        <div className={'chain-status ' + item.status} role="status">
          {item.status === 'pending' ? (
            <LoaderCircle size={16} className={stage === 'pending' ? 'animate-spin' : ''} />
          ) : item.status === 'failed' ? (
            <CircleAlert size={16} />
          ) : (
            <CheckCircle2 size={16} />
          )}
          <b>
            {item.status === 'pending'
              ? t('等待确认', 'Pending')
              : item.status === 'failed'
                ? t('已回滚', 'Reverted')
                : t('交易确认', 'Confirmed')}
          </b>
          <Explorer tx value={item.hash} />
          {item.status === 'pending' && !stage ? (
            <button disabled={!!checking} onClick={() => recheck(item)}>
              {t('重新查询', 'Check again')}
            </button>
          ) : (
            !stage && <button onClick={() => note(undefined)}>{t('收起', 'Dismiss')}</button>
          )}
        </div>
      )}
      <div className="chain-nav">
        <div className="tabs">
          {(
            [
              ['markets', t('市场', 'Markets')],
              ['holdings', t('我的持仓', 'Positions')],
              ['activity', t('交易记录', 'Activity')],
            ] as const
          ).map(([id, title]) => (
            <button
              aria-pressed={view === id}
              className={view === id ? 'active' : ''}
              key={id}
              onClick={() => tab(id)}
            >
              {title}
            </button>
          ))}
        </div>
        {snapshot && (
          <div className="block-height">
            <i className={stale ? 'paused' : ''} />
            <span>{t('区块', 'Block')}</span> {String(snapshot.height)}
            <button
              className="icon-btn"
              disabled={loading}
              aria-label={t('刷新区块', 'Refresh block')}
              onClick={refresh}
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>
        )}
      </div>
      {stale && (
        <div className="chain-warning" role="alert">
          <CircleAlert size={18} />
          {error ? friendlyError(error, t) : t('快照已过期。', 'Snapshot expired.')}
          <button disabled={loading} className="chain-link" onClick={refresh}>
            {t('重试', 'Retry')}
          </button>
        </div>
      )}
      {view === 'activity' ? (
        <section className="panel chain-journal">
          <History />
        </section>
      ) : !address ? (
        <section className="panel">
          <Empty title={t('此网络尚未选择合约', 'Select a contract on this network')}>
            <Button onClick={() => dialog('contracts')}>
              <FileCode2 />
              {t('导入或部署合约', 'Import or deploy a contract')}
            </Button>
          </Empty>
        </section>
      ) : !snapshot && loading ? (
        <Loading />
      ) : snapshot ? (
        <div className="chain-grid">
          <div className="chain-primary">
            {view === 'holdings' ? (
              <section className="panel">
                <Positions />
              </section>
            ) : selected ? (
              <MarketRows selected={selected} />
            ) : null}
            <Pagination
              page={page}
              max={count}
              setPage={(n) => {
                update(undefined)
                load(true)
                setPage(n)
              }}
            />
            {owner && readyToSign && (
              <Button variant="outline" disabled={busy || stale} onClick={() => dialog('create')}>
                <Plus />
                {t('创建自定义市场', 'Create a custom market')}
              </Button>
            )}
            {view === 'markets' && selected && <Rules market={selected} />}
            {view === 'markets' &&
              selected &&
              !selected.result &&
              now < selected.closesAt &&
              !selected.paused && <Depth key={String(selected.id)} market={selected} />}
            {view === 'markets' && <Rounds />}
          </div>
          {view === 'markets' && selected ? (
            <Ticket key={selected.id + ':' + selection.version} market={selected} initial={selection} />
          ) : (
            <section className="panel chain-about">
              <Box size={23} className="blue" />
              <h2>{networks[net].name}</h2>
              <p>
                {t(
                  '持仓与积分记录在当前合约内。已领取的份额只作历史展示，不再参与结算。',
                  'Each contract keeps its own credits and positions. Redeemed shares are shown for history only.',
                )}
              </p>
              <button className="chain-link" onClick={() => dialog('contracts')}>
                <Link2 size={15} />
                {t('管理合约', 'Manage contracts')}
              </button>
            </section>
          )}
        </div>
      ) : null}
      <footer className="chain-footer">
        <span>
          {t(
            '测试网独立账本 · PX 无现金价值，不能充值或提现',
            'Separate testnet ledger · PX has no cash value and cannot be deposited or withdrawn',
          )}
        </span>
        {address && <Explorer value={address} />}
      </footer>
      {overlay === 'contracts' && <Contracts close={() => dialog(null)} />}
      {overlay === 'create' && <NewMarket close={() => dialog(null)} />}
      {overlay === 'gas' && <GasDialog close={() => dialog(null)} />}
      {overlay === 'help' && <Guide close={() => dialog(null)} />}
      {reviewing && (
        <Review
          action={reviewing}
          close={() => {
            if (!lock.current) review(null)
          }}
          error={problem}
          stage={stage ? t('预检并等待钱包确认', 'Checking and waiting for wallet') : ''}
          submit={submit}
        />
      )}
    </DeskContext.Provider>
  )
}

function Guide({ close }: { close: () => void }) {
  const { t } = useX()
  return (
    <Modal open close={close} title={t('测试网交易指南', 'Testnet guide')}>
      <div className="chain-guide">
        {[
          [
            t('连接测试钱包', 'Use a test wallet'),
            t(
              '在钱包浏览器或装有扩展的浏览器中选择网络，核对当前域名并签署登录消息。请使用独立测试账户。',
              'Choose a network in a wallet browser or extension. Check the domain and sign the login message. Use a dedicated test account.',
            ),
          ],
          [
            t('准备手续费和 PX', 'Get gas and PX'),
            t(
              '在「测试币」申请测试手续费，再从合约领取一次 10,000 PX。PX 与模拟账户积分互不相通。',
              'Get test gas, then claim 10,000 PX from this contract once per address. PX is separate from demo credits.',
            ),
          ],
          [
            t('检查交易与回执', 'Review your order and receipt'),
            t(
              '成交价随池内份额变化。核对方向、滑点和支付上限。每笔操作都需钱包确认，结果以区块浏览器为准。',
              'The pool sets prices dynamically. Check the side, slippage and limits. Each operation needs wallet confirmation. Check the explorer for final status.',
            ),
          ],
          [
            t('结算后领取', 'Claim after settlement'),
            t(
              '公开轮次截止后任何人均可触发合约判定，再到「我的持仓」领取。自定义市场由部署者决定结果。',
              'Anyone can trigger rules-based settlement on closed public rounds. Claim in Positions. Custom markets rely on the deployer.',
            ),
          ],
        ].map(([title, body], i) => (
          <div key={title}>
            <span>{i + 1}</span>
            <div>
              <b>{title}</b>
              <p>{body}</p>
            </div>
          </div>
        ))}
        <p>
          {t(
            '测试网数据可能重置。未经过独立第三方审计。请勿使用真实资产。',
            'Testnet state may reset. No independent third-party audit. Do not use real funds.',
          )}
        </p>
      </div>
    </Modal>
  )
}
function Loading() {
  return (
    <div className="chain-grid" role="status" aria-label="Loading">
      <div className="skeleton h-96" />
      <div className="skeleton h-96" />
    </div>
  )
}
