'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { isHash } from 'viem/utils'
import {
  ArrowUpRight,
  Braces,
  CheckCircle2,
  CircleAlert,
  ExternalLink,
  FileSearch,
  Fingerprint,
  LoaderCircle,
  Search,
  ShieldCheck,
} from 'lucide-react'
import { type Receipt, inspectReceipt } from '@/eth/checkout'
import { vibenet } from '@/eth/deployment'
import { runtimeHash } from '@/eth/contract'
import { networks } from '@/web3/networks'
import { short } from '@/web3/client'
import { CopyValue, language, navigate, pathPrefix } from './common'
import { problem, receiptLink, verb } from './orders'
import { Glyph, price, products } from './products'

function HashLine({ en, caption, value }: { en: boolean; caption: string; value: string }) {
  return (
    <div className="et-identity">
      <span>{caption}</span>
      <div className="et-hash">
        <code>{value}</code>
        <CopyValue text={value} title={language(en)('复制', 'Copy') + ' ' + caption} en={en} iconOnly />
      </div>
    </div>
  )
}
function Result({ en, data: r }: { en: boolean; data: Receipt }) {
  const t = language(en)
  const good = r.status === 'confirmed'
  const refund = r.action === 'buy' && r.amountWei ? BigInt(r.valueWei) - BigInt(r.amountWei) : 0n
  return (
    <article className="et-found" aria-label={t('交易回执', 'Transaction receipt')}>
      <div className="ax-section-title">
        <h2 className={good ? 'ax-ok' : 'ax-bad'}>
          {good ? <CheckCircle2 size={19} /> : <CircleAlert size={19} />}
          {good ? t('已核验', 'Verified') : t('交易已回滚', 'Reverted')}
        </h2>
        <a href={pathPrefix + '/api/v1/receipt/?hash=' + r.hash} target="_blank" rel="noreferrer">
          <Braces size={15} />
          JSON
        </a>
      </div>
      <dl className="ax-calcs">
        <div>
          <dt>{t('执行操作', 'Action')}</dt>
          <dd>
            {verb(r.action, en)}
            {r.marketId ? ' · #' + r.marketId : ''}
            {r.side ? ' · ' + r.shares + ' ' + r.side : ''}
          </dd>
        </div>
        {r.outcome && (
          <div>
            <dt>{t('结果', 'Outcome')}</dt>
            <dd>{r.outcome === '1' ? 'YES' : 'NO'}</dd>
          </div>
        )}
        <div>
          <dt>{t('交易附带金额', 'Transaction value')}</dt>
          <dd>{price(r.valueWei)} ETH</dd>
        </div>
        {r.amountWei !== undefined && (
          <div>
            <dt>{r.action === 'buy' ? t('实际支出', 'Filled cost') : t('实际收回', 'Proceeds')}</dt>
            <dd>{price(r.amountWei)} ETH</dd>
          </div>
        )}
        {refund > 0n && (
          <div>
            <dt>{t('差额退回', 'Refund')}</dt>
            <dd>{price(refund)} ETH</dd>
          </div>
        )}
        <div>
          <dt>{t('区块高度', 'Block')}</dt>
          <dd>#{r.inclusion.height}</dd>
        </div>
        <div>
          <dt>{t('确认区块数', 'Confirmations')}</dt>
          <dd>{r.inclusion.confirmations}</dd>
        </div>
        <div>
          <dt>{t('打包时间', 'Mined')}</dt>
          <dd>{r.inclusion.time.slice(0, 19).replace('T', ' ')} UTC</dd>
        </div>
      </dl>
      <HashLine en={en} caption={t('发送地址', 'Sender')} value={r.from} />
      <HashLine en={en} caption={t('交易哈希', 'Transaction hash')} value={r.hash} />
      <HashLine en={en} caption={t('调用数据哈希', 'Calldata hash')} value={r.inputHash} />
      <HashLine en={en} caption={t('区块哈希', 'Block hash')} value={r.inclusion.hash} />
      <p className="et-detail">
        {t(
          '当前快照已核对发送人、合约、调用数据、事件和区块归属。金额不含网络费。请同时比对你保存的原始订单。',
          'Snapshot checked against sender, contract, input, logs and block inclusion. Excludes gas. Compare with your own saved order.',
        )}
      </p>
    </article>
  )
}

export function Receipts({ en, initial }: { en: boolean; initial: string }) {
  const t = language(en)
  const [hash, edit] = useState(initial)
  const [data, fill] = useState<Receipt>()
  const [busy, loading] = useState(Boolean(initial))
  const [interactive, enable] = useState(false)
  const [error, warn] = useState<[string, string]>()
  const seq = useRef(0)
  const invalidate = useCallback(() => {
    seq.current += 1
  }, [])
  const lookup = useCallback(async (value: string) => {
    const ticket = ++seq.current
    edit(value)
    fill(undefined)
    loading(true)
    warn(undefined)
    try {
      if (!isHash(value)) throw Error('INVALID_HASH')
      const result = await inspectReceipt(value)
      if (ticket === seq.current) fill(result)
    } catch (e) {
      // Switching languages must not fetch a receipt twice or overwrite an edit.
      if (ticket === seq.current) warn([problem(e, false), problem(e, true)])
    } finally {
      if (ticket === seq.current) loading(false)
    }
  }, [])
  useEffect(() => {
    let active = true
    queueMicrotask(() => {
      if (!active) return
      enable(true)
      if (initial) void lookup(initial)
    })
    return () => {
      active = false
      invalidate()
    }
  }, [initial, lookup, invalidate])
  return (
    <>
      <div className="ax-banner">
        <div>
          <div className="ax-title">
            <h1>{t('交易核验', 'Verify a transaction')}</h1>
            <span>Base Vibenet</span>
          </div>
          <p>
            {t(
              '通过 OddsFlock API 和官方 RPC 交叉核对交易收据，无需登录。',
              'Cross-check the OddsFlock receipt API against the official RPC. No login required.',
            )}
          </p>
        </div>
        <a href={navigate(en, true) + '#get_receipt'} className="et-link">
          get_receipt <ArrowUpRight size={16} />
        </a>
      </div>
      <div className="ax-grid et-columns">
        <section className="ax-pane et-receipts">
          <div className="ax-section-title">
            <h2>
              <FileSearch size={19} />
              {t('查询链上回执', 'Look up a receipt')}
            </h2>
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void lookup(hash.trim())
            }}
          >
            <label htmlFor="et-hash-input">{t('交易哈希', 'Transaction hash')}</label>
            <div className="et-filter">
              <input
                id="et-hash-input"
                disabled={!interactive}

                spellCheck={false}
                autoCapitalize="none"
                autoComplete="off"
                placeholder="0x…"
                value={hash}
                onChange={(e) => {
                  seq.current++
                  edit(e.target.value)
                  fill(undefined)
                  loading(false)
                  warn(undefined)
                }}
              />
              <button className="ax-primary" disabled={!interactive || busy || !hash.trim()}>
                {busy ? <LoaderCircle className="ax-spin" size={16} /> : <Search size={16} />}
                {t('核验', 'Verify')}
              </button>
            </div>
            <p className="et-detail">
              {t(
                '仅输入公开交易哈希。请勿粘贴私钥、助记词或钱包签名。',
                'Public transaction hashes only. Never paste a key, seed phrase or signature.',
              )}
            </p>
          </form>
          {busy && (
            <p role="status" className="et-message">
              <LoaderCircle className="ax-spin" size={17} />
              {t('正在核对区块和事件…', 'Checking block and event logs…')}
            </p>
          )}
          {error && (
            <div role="alert" className="et-message ax-bad">
              <CircleAlert size={17} />
              {t(...error)}
            </div>
          )}
          {data && <Result data={data} en={en} />}
          {!data && (
            <div className="et-examples">
              <h3>{t('用首轮注资交易试一下', 'Try a launch transaction')}</h3>
              {vibenet.rounds.map((tx, i) => (
                <a key={tx} href={receiptLink(tx, en)}>
                  <Glyph kind={i + 1} />
                  <span>
                    <b>
                      #{i + 1} · {products[i].metric[+en]}
                    </b>
                    <span>{short(tx)}</span>
                  </span>
                  <strong>0.01 ETH</strong>
                  <ArrowUpRight size={16} />
                </a>
              ))}
            </div>
          )}
        </section>
        <section className="ax-pane et-network">
          <div className="ax-section-title">
            <h2>
              <Fingerprint size={19} />
              {t('合约身份', 'Contract identity')}
            </h2>
            <a href={networks[vibenet.chain].explorer} target="_blank" rel="noreferrer">
              {t('浏览器', 'Explorer')} <ExternalLink size={14} />
            </a>
          </div>
          <div className="et-network-tag">
            <ShieldCheck size={20} />
            Base Vibenet · {vibenet.chain}
          </div>
          <HashLine caption={t('合约地址', 'Contract address')} value={vibenet.address} en={en} />
          <HashLine caption={t('运行时代码哈希', 'Runtime code hash')} value={runtimeHash} en={en} />
          <HashLine caption={t('部署哈希', 'Deployment hash')} value={vibenet.transaction} en={en} />
          <p className="et-detail">
            {t(
              '仅核验指定合约的调用。部署交易请在链上浏览器核对。开发网可能重置。',
              'Checks calls to the pinned contract only. Use the explorer for deployment. The devnet can reset.',
            )}
          </p>
        </section>
      </div>
    </>
  )
}
