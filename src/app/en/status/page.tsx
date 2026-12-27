import { HubPageShell, hubPageInfo } from '@/components/v31/shell'
import { SettlementStatus } from '@/components/v31/status'

export const metadata = hubPageInfo('status', true)
export default function Page() {
  return (
    <HubPageShell en={true} page="status">
      <SettlementStatus en={true} />
    </HubPageShell>
  )
}
