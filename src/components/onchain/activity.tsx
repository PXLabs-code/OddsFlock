'use client'

import { useEffect, useState } from 'react'
import { ArrowDown, CircleAlert, Download, Earth, LoaderCircle, Monitor, RefreshCw } from 'lucide-react'
import type { Address } from 'viem'
import { date } from '@/lib/utils'
import { activityWindow, loadActivity, type ActivityPage, type Activity } from '@/web3/activity'
import { type NetworkId } from '@/web3/networks'
import { Empty } from '../common'
import { Button } from '../ui/button'
import { useX } from '../exchange'
import { actionName, count, Explorer, px, SignIn, useDesk } from './shared'
import { LocalHistory } from './markets'

type Account = { net: NetworkId; address: Address; signer: Address }

function exportActivity({ net, address, signer }: Account, records: Activity[]) {
  // Every cell is a constant, an ABI-validated identifier, a timestamp or a number.
  // Never include user-submitted titles or wallet provider metadata in spreadsheet cells.
  const data = [
    [
      'chain_id',
      'contract',
      'account',
      'block',
      'utc',
      'action',
      'market',
      'side',
      'shares',
      'delta_px',
      'transaction_hash',
      'log_index',
    ],
    ...records.map((r) => [
      net,
      address,
      signer,
      r.block,
      new Date(r.at).toISOString(),
      r.type,
      r.market ?? '',
      r.yes === undefined ? '' : r.yes ? 'YES' : 'NO',
      r.shares ?? '',
      (r.type === 'buy' ? '-' : '') + px(r.amount).replaceAll(',', ''),
      r.hash,
      r.logIndex,
    ]),
  ]
  const file = new Blob([data.map((fields) => fields.join(',')).join('\r\n') + '\r\n'], {
    type: 'text/csv;charset=utf-8',
  })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(file)
  a.download = 'PredictX-' + net + '-' + signer.slice(0, 8) + '-activity.csv'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

export function History() {
  const { t } = useX()
  const { session, net, address, history } = useDesk()
  const [source, switchTo] = useState<'local' | 'chain'>(history.length || !address ? 'local' : 'chain')
  if (!session)
    return (
      <Empty title={t('登录查看此钱包的交易记录', 'Sign in to see wallet activity')}>
        <SignIn />
      </Empty>
    )
  return (
    <>
      <div className="chain-source" role="group" aria-label={t('记录来源', 'Activity source')}>
        <button aria-pressed={source === 'local'} onClick={() => switchTo('local')}>
          <Monitor size={16} />
          {t('本机提交', 'This device')}
        </button>
        <button aria-pressed={source === 'chain'} onClick={() => switchTo('chain')}>
          <Earth size={16} />
          {t('链上记录', 'On-chain')}
        </button>
      </div>
      {source === 'local' ? (
        <LocalHistory />
      ) : !address ? (
        <Empty title={t('选择合约后查询链上记录', 'Choose a contract to load its activity')} />
      ) : (
        <Events
          key={net + ':' + address + ':' + session.address}
          net={net}
          address={address}
          signer={session.address}
        />
      )}
    </>
  )
}

function Events(account: Account) {
  const { net, address, signer } = account
  const { t, lang, hidden } = useX()
  const [page, display] = useState<ActivityPage>()
  const [loading, load] = useState(true)
  const [failure, fail] = useState(false)
  const [block, edit] = useState('')
  const [request, search] = useState<{ end?: bigint; append?: boolean }>({})
  useEffect(() => {
    let current = true
    loadActivity(net, address, signer, request.end)
      .then((records) => {
        if (!current) return
        display((older) => {
          if (
            !older ||
            !request.append ||
            request.end === undefined ||
            request.end !== older.next ||
            records.toBlock + 1n !== older.fromBlock
          )
            return records
          const seen = new Set(older.items.map((r) => r.hash + ':' + r.logIndex))
          return {
            ...records,
            toBlock: older.toBlock,
            items: [...older.items, ...records.items.filter((r) => !seen.has(r.hash + ':' + r.logIndex))],
          }
        })
      })
      .catch(() => {
        if (current) fail(true)
      })
      .finally(() => {
        if (current) load(false)
      })
    return () => {
      current = false
    }
  }, [net, address, signer, request])
  function query(end?: bigint, append = false) {
    if (loading) return
    if (!append) display(undefined)
    fail(false)
    load(true)
    search({ end, append })
  }
  const records = page?.items ?? []
  const end = /^[1-9]\d{0,12}$/.test(block) ? BigInt(block) : undefined
  const windowSize = count(activityWindow(net))
  return (
    <section className="chain-log" aria-busy={loading}>
      <div className="chain-log-head">
        <span>
          {t('当前合约', 'Contract')} <Explorer value={address} />
        </span>
        <div>
          <button
            className="chain-link"
            disabled={loading}
            onClick={() => {
              edit('')
              query()
            }}
          >
            <RefreshCw size={14} />
            {t('刷新', 'Refresh')}
          </button>
          {!!records.length && !hidden && (
            <button
              className="chain-link"
              disabled={loading}
              onClick={() => exportActivity(account, records)}
            >
              <Download size={15} />
              {t('导出 CSV', 'Export CSV')}
            </button>
          )}
        </div>
      </div>
      <p className="chain-history-hint">
        {t(
          '从合约读取领分、成交与兑付。仅导出已加载的记录。',
          'Funding, trades and claims from this contract. Exports include only loaded events.',
        )}
      </p>
      <details className="chain-log-options">
        <summary>{t('按区块查询', 'Find by block')}</summary>
        <form
          className="chain-log-range"
          onSubmit={(e) => {
            e.preventDefault()
            if (end !== undefined) query(end)
          }}
        >
          <label htmlFor="event-block">
            {t('每次向前查询最多 ' + windowSize + ' 个区块', 'Up to ' + windowSize + ' blocks per page')}
          </label>
          <div>
            <input
              id="event-block"
              className="field"
              inputMode="numeric"
              type="text"
              autoComplete="off"
              aria-label={t('截止区块', 'End block')}
              placeholder={t('截止区块', 'End block')}
              value={block}
              onChange={(e) => {
                if (/^\d{0,13}$/.test(e.target.value)) edit(e.target.value.replace(/^0+(?=\d)/, ''))
              }}
            />
            <Button variant="outline" type="submit" size="sm" disabled={loading || end === undefined}>
              {t('定位', 'Jump')}
            </Button>
          </div>
        </form>
      </details>
      {page && (
        <div className="chain-log-summary">
          <span>
            #{String(page.fromBlock)} – #{String(page.toBlock)}
          </span>
          <span>{t(records.length + ' 条记录', records.length + ' events')}</span>
        </div>
      )}
      {records.map((r) => (
        <div className="chain-receipt" key={r.hash + ':' + r.logIndex}>
          <div>
            <b>
              {actionName(r.type, t)}
              {r.market ? ' · #' + r.market : ''}
            </b>
            {r.shares !== undefined && (
              <small className="chain-fill">
                {hidden ? '••••' : count(r.shares)} {r.yes ? 'YES' : 'NO'}
              </small>
            )}
            <small>
              {date(r.at, lang, true)} · #{String(r.block)}
            </small>
          </div>
          <Explorer tx value={r.hash} />
          <span className={r.type === 'buy' ? 'down' : 'up'}>
            {hidden ? '••••' : (r.type === 'buy' ? '−' : '+') + px(r.amount)} PX
          </span>
        </div>
      ))}
      {!loading && !failure && !records.length && (
        <div className="chain-log-empty">
          {t('已查区块内没有相关记录。', 'No activity in these blocks.')}
        </div>
      )}
      {failure ? (
        <div className="chain-warning" role="alert">
          <CircleAlert size={16} />
          {t(
            '暂时无法核对这批区块，请重试或在区块浏览器查看。',
            'Unable to verify these blocks. Retry or check the explorer.',
          )}
          <button className="chain-link" onClick={() => query(request.end, request.append)}>
            {t('重试', 'Retry')}
          </button>
        </div>
      ) : loading ? (
        <div className="chain-log-loading" role="status">
          <LoaderCircle size={16} className="animate-spin" />
          {t('正在读取链上记录…', 'Reading contract events…')}
        </div>
      ) : page?.next !== undefined ? (
        <Button
          className="chain-earlier"
          variant="outline"
          size="sm"
          onClick={() => query(page.next, true)}
        >
          <ArrowDown />
          {t('查询更早区块', 'Load earlier blocks')}
        </Button>
      ) : null}
    </section>
  )
}
