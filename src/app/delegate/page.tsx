import { HubPageShell, hubPageInfo } from '@/components/v31/shell'
import { AgentWallet } from '@/components/v31/wallet'

export const metadata = hubPageInfo('delegate', false)
export default function Page() {
  return (
    <HubPageShell en={false} page="delegate">
      <AgentWallet en={false} />
    </HubPageShell>
  )
}
