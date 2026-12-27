import { HubPageShell, hubPageInfo } from '@/components/v31/shell'
import { SettlementStatus } from '@/components/v31/status'

export const metadata = hubPageInfo('status', false)
export default function Page() {
  return (
    <HubPageShell en={false} page="status">
      <SettlementStatus en={false} />
    </HubPageShell>
  )
}
