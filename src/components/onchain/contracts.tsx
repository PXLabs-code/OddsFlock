'use client'
import { useState, useEffect } from 'react'
import {
  BellRing,
  Bookmark,
  ChevronRight,
  ExternalLink,
  FileCode2,
  LoaderCircle,
  Plus,
  ShieldCheck,
  Trash2,
} from 'lucide-react'
import { getAddress, isAddress, type Address } from 'viem'
import { toast } from 'sonner'
import { useX } from '../exchange'
import { Modal } from '../common'
import { Button } from '../ui/button'
import { friendlyError, savedContracts, short } from '@/web3/client'
import { networks } from '@/web3/networks'
import { preset } from '@/web3/deployment'
import { runtimeHash } from '@/web3/contract'
import { gasFaucet, verifyContract } from '@/web3/chain'
import { asLocal } from '@/lib/utils'
import { useWallet } from '../wallet'
import { actionName, Explorer, SignIn, useDesk } from './shared'

export function Contracts({ close }: { close: () => void }) {
  const { t } = useX()
  const { net, address, snapshot, stale, session, readyToSign, busy, setContract, connect, review } =
    useDesk()
  const [list, save] = useState<Address[]>([])
  const [value, type] = useState('')
  const [problem, fail] = useState('')
  const [pending, wait] = useState(false)
  const [verified, setVerified] = useState<{ address: Address; owner: Address }>()
  const [readError, warning] = useState(false)
  const original = preset[net]
  useEffect(() => {
    if (!session) return
    let active = true
    savedContracts('saved', session)
      .then((result) => {
        if (active) save(result)
      })
      .catch(() => {
        if (active) warning(true)
      })
    return () => {
      active = false
    }
  }, [session])
  async function bookmark(target: Address, remove: boolean) {
    if (!session || pending) return
    fail('')
    wait(true)
    try {
      if (!remove) await verifyContract(net, target)
      save(await savedContracts(remove ? 'remove' : 'save', session, target))
      warning(false)
      toast.success(
        remove
          ? t('收藏已移除', 'Bookmark removed')
          : t('已存至钱包账户', 'Saved to your wallet profile'),
      )
    } catch (err) {
      fail(
        err instanceof Error && err.message === 'limit'
          ? t('最多收藏 12 个合约。', 'You can save up to 12 contracts.')
          : friendlyError(err, t),
      )
    } finally {
      wait(false)
    }
  }
  async function inspect(input: string) {
    if (pending) return
    fail('')
    setVerified(undefined)
    if (!isAddress(input.trim())) {
      fail(t('请输入有效的 EVM 合约地址。', 'Enter a valid EVM contract address.'))
      return
    }
    wait(true)
    try {
      const next = getAddress(input.trim())
      const { loadSnapshot } = await import('@/web3/chain')
      const info = await loadSnapshot(net, next)
      setVerified({ address: next, owner: info.owner })
    } catch (e) {
      fail(friendlyError(e, t))
    } finally {
      wait(false)
    }
  }
  const saved = !!address && list.includes(address)
  return (
    <Modal open title={t('管理合约', 'Manage contracts')} close={close}>
      <div className="stack w3-stack">
        {address && snapshot && !stale && (
          <div className="contract-check">
            <div className="row">
              <b>
                <ShieldCheck size={17} />
                {t('代码匹配', 'Code matches')}
              </b>
              {session && (
                <button
                  className="chain-link"
                  disabled={pending}
                  onClick={() => bookmark(address, saved)}
                >
                  <Bookmark size={15} fill={saved ? 'currentColor' : 'none'} />
                  {saved ? t('已收藏', 'Saved') : t('收藏', 'Save')}
                </button>
              )}
            </div>
            <div>
              {networks[net].name} · {t('合约地址', 'Contract address')} <Explorer value={address} />
            </div>
            <div>
              {t('部署者', 'Deployer')} <Explorer value={snapshot.owner} />
            </div>
            <details>
              <summary>{t('运行时代码哈希', 'Runtime bytecode hash')}</summary>
              <code>{runtimeHash}</code>
            </details>
          </div>
        )}
        {original && original !== address && (
          <Button
            disabled={busy}
            variant="outline"
            onClick={() => {
              setContract(original)
              close()
            }}
          >
            {t('回到官方测试合约', 'Use the default contract')}
          </Button>
        )}
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault()
            void inspect(value)
          }}
        >
          <label>
            {t('导入 PredictX 合约', 'Import a PredictX contract')}
            <input
              className="field"
              autoCorrect="off"
              spellCheck={false}
              autoCapitalize="off"
              disabled={pending}
              value={value}
              placeholder="0x…"
              onChange={(e) => {
                type(e.target.value)
                setVerified(undefined)
                fail('')
              }}
            />
          </label>
          <Button variant="outline" disabled={pending || !value.trim()}>
            {pending ? <LoaderCircle className="animate-spin" /> : <FileCode2 />}
            {t('检查合约代码', 'Verify contract code')}
          </Button>
        </form>
        {verified && verified.address.toLowerCase() === value.trim().toLowerCase() && (
          <div className="contract-check">
            <b>
              <ShieldCheck size={16} />
              {t('合约代码已验证', 'Bytecode verified')}
            </b>
            <Explorer value={verified.address} full />
            <span>
              {t('自定义市场结果由此部署者决定', 'Custom outcomes set by this deployer')}{' '}
              <Explorer value={verified.owner} />
            </span>
            <Button
              disabled={busy || pending}
              onClick={() => {
                setContract(verified.address)
                close()
              }}
            >
              {t('使用此合约', 'Use contract')}
            </Button>
          </div>
        )}
        {problem && (
          <div className="wallet-error" role="alert">
            {problem}
          </div>
        )}
        {readError && (
          <p className="helper">{t('暂时无法读取钱包收藏。', 'Wallet bookmarks are unavailable.')}</p>
        )}
        {session && list.length > 0 && (
          <div className="saved-contracts">
            <b>{t('我的合约收藏', 'My saved contracts')}</b>
            {list.map((item) => (
              <div key={item} className="row">
                <button
                  disabled={pending}
                  onClick={() => {
                    type(item)
                    void inspect(item)
                  }}
                >
                  {short(item)} <ChevronRight size={15} />
                </button>
                <button
                  className="icon-btn"
                  disabled={pending}
                  aria-label={t('移除收藏', 'Remove bookmark')}
                  onClick={() => bookmark(item, true)}
                >
                  <Trash2 size={15} />
                </button>
              </div>
            ))}
          </div>
        )}
        <p className="helper">
          {t(
            '仅支持当前版本的合约。收藏后，同一钱包在其他设备登录也能找到该地址。部署新合约会创建独立市场和积分。',
            'Only matching bytecode is supported. Saved addresses sync with this wallet. A new deployment has separate markets and credits.',
          )}
        </p>
        {readyToSign ? (
          <Button
            disabled={busy || pending}
            onClick={() => {
              close()
              review({ type: 'deploy' })
            }}
          >
            <Plus />
            {actionName('deploy', t)}
          </Button>
        ) : (
          <button
            className="wallet-trigger"
            onClick={() => {
              close()
              connect()
            }}
          >
            {t('登录以部署或收藏', 'Sign in to deploy or save')}
          </button>
        )}
      </div>
    </Modal>
  )
}
export function NewMarket({ close }: { close: () => void }) {
  const { t } = useX()
  const { now, review } = useDesk()
  const [title, setTitle] = useState(''),
    [rules, setRules] = useState('')
  const [time, setTime] = useState(asLocal(Number(now + 86400n) * 1000))
  const [prob, setProb] = useState('50')
  const deadline = Date.parse(time) / 1000
  const end = Number.isSafeInteger(deadline) ? BigInt(deadline) : 0n
  const encoder = new TextEncoder()
  const oversized =
    encoder.encode(title.trim()).length > 512 || encoder.encode(rules.trim()).length > 2048
  const error = oversized
    ? t('标题或规则超出链上字节限制。', 'Title or rules exceed the byte limit.')
    : end <= now + 30n || end > now + 31536000n
      ? t(
          '截止时间需晚于当前 30 秒，并在 365 天以内。',
          'Set the deadline between 30 seconds and 365 days from now.',
        )
      : !/^\d{1,2}(\.\d{1,2})?$/.test(prob) || Number(prob) < 1 || Number(prob) > 99
        ? t('概率应在 1% 至 99% 之间。', 'Use a probability from 1% to 99%.')
        : ''
  const ready = !!title.trim() && !!rules.trim() && !error
  return (
    <Modal open title={t('创建自定义市场', 'Create a custom market')} close={close}>
      <form
        className="stack w3-stack"
        onSubmit={(e) => {
          e.preventDefault()
          if (!ready) return
          close()
          review({
            type: 'createMarket',
            title: title.trim(),
            rules: rules.trim(),
            end,
            bps: BigInt(Math.round(Number(prob) * 100)),
          })
        }}
      >
        <label>
          {t('预测问题', 'Question')}
          <input
            required
            className="field"
            value={title}
            maxLength={512}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <label>
          {t('结算规则和依据', 'Resolution rules and source')}
          <textarea
            required
            className="field"
            value={rules}
            maxLength={2048}
            onChange={(e) => setRules(e.target.value)}
          />
        </label>
        <label>
          {t('截止时间（本地时间）', 'Close time (local)')}
          <input
            required
            type="datetime-local"
            className="field"
            value={time}
            onChange={(e) => setTime(e.target.value)}
          />
        </label>
        <label>
          {t('初始 YES 概率 (%)', 'Starting YES chance (%)')}
          <input
            required
            inputMode="decimal"
            className="field"
            value={prob}
            onChange={(e) => setProb(e.target.value)}
          />
        </label>
        {error && (
          <div role="alert" className="wallet-error">
            {error}
          </div>
        )}
        <p className="helper">
          {t(
            '问题和规则会永久公开，提交后无法修改。须由你在截止后 24 小时内判定结果。',
            'The question and rules become public and immutable. Resolve within 24 hours after close.',
          )}
        </p>
        <Button disabled={!ready}>{t('核对市场', 'Review market')}</Button>
      </form>
    </Modal>
  )
}
export function GasDialog({ close }: { close: () => void }) {
  const { t } = useX(),
    { wallet } = useWallet()
  const { session, readyToSign, net } = useDesk()
  const [pending, wait] = useState(false),
    [notice, error] = useState(''),
    [done, setHash] = useState<string[]>([])
  const get = async () => {
    if (!session || !wallet || pending || net !== 42431) return
    error('')
    wait(true)
    try {
      setHash(await gasFaucet(session, wallet.provider))
    } catch (e) {
      error(friendlyError(e, t))
    } finally {
      wait(false)
    }
  }
  return (
    <Modal open close={close} title={t('测试网手续费', 'Test gas')}>
      <div className="stack w3-stack">
        <div className="wallet-safety">
          <BellRing size={16} />
          {t(
            'PX 只用于合约记账。发送交易时，钱包还需要测试网手续费。请勿转入真实资产。',
            'PX is for contract accounting. Transactions also need test gas. Never deposit real assets.',
          )}
        </div>
        {net === 42431 ? (
          <>
            {session && <Explorer value={session.address} full />}
            <p>
              {t(
                '向 Tempo 官方水龙头提交当前公开地址，申请无实际价值的测试稳定币，用于支付 Moderato 手续费。已有测试币时无需重复领取。',
                'Submit this public address to the Tempo faucet for valueless test stablecoins to pay Moderato fees. Only request if needed.',
              )}
            </p>
            <p className="helper">
              {t(
                '以测试稳定币到账记录为准。钱包显示的原生 USD 余额是网络占位值。',
                'Check the test stablecoin receipts. The native USD balance shown by a wallet may be a placeholder.',
              )}
            </p>
            {done.length > 0 ? (
              <div className="contract-check">
                <b>{t('领取成功', 'Funded')}</b>
                {done.map((hash) => (
                  <Explorer value={hash} tx key={hash} />
                ))}
              </div>
            ) : readyToSign ? (
              <Button onClick={get} disabled={pending}>
                {pending ? <LoaderCircle className="animate-spin" /> : null}
                {t('申请测试手续费', 'Request test gas')}
              </Button>
            ) : (
              <SignIn />
            )}
          </>
        ) : net === 31337 ? (
          <p>
            {t('请在本地 Anvil 节点中准备测试余额。', 'Fund the test account on the local Anvil node.')}
          </p>
        ) : (
          <a
            className="chain-link"
            rel="noopener noreferrer"
            target="_blank"
            href={
              net === 84532
                ? 'https://docs.base.org/get-started/get-funds#testnet-base-sepolia'
                : 'https://ethereum.org/developers/docs/networks/#sepolia'
            }
          >
            {networks[net].name} · {t('测试币获取指南', 'Faucet guide')} <ExternalLink size={15} />
          </a>
        )}
        {notice && (
          <div role="alert" className="wallet-error">
            {notice}
          </div>
        )}
      </div>
    </Modal>
  )
}
