import { HubPageShell, hubPageInfo } from '@/components/v31/shell'
import { AgentBoard } from '@/components/v31/board'

export const metadata = hubPageInfo('agents', false)
export default function Page() {
  return (
    <HubPageShell en={false} page="agents">
      <AgentBoard en={false} />
    </HubPageShell>
  )
}
