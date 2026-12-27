import { ShieldAlert } from 'lucide-react'

export function WalletPaused({ en }: { en: boolean }) {
  return (
    <div className="wallet-safety" role="note" data-wallet-paused="">
      <ShieldAlert className="shrink-0" size={17} />
      <span>
        {en
          ? 'Read only. Wallet sign-in, signing and transactions are paused. Public data remains available.'
          : '当前仅供浏览。钱包登录、签名和交易已暂停，仍可查询公开信息。'}
      </span>
    </div>
  )
}
