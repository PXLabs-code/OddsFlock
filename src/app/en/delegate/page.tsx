import { HubPageShell, hubPageInfo } from '@/components/v31/shell'
import { AgentWallet } from '@/components/v31/wallet'

export const metadata = hubPageInfo('delegate', true)
export default function Page() {
  return (
    <HubPageShell en={true} page="delegate">
      <AgentWallet en={true} />
    </HubPageShell>
  )
}
