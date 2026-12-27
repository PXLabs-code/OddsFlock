import { HubPageShell, hubPageInfo } from '@/components/v31/shell'
import { AgentBoard } from '@/components/v31/board'

export const metadata = hubPageInfo('agents', true)
export default function Page() {
  return (
    <HubPageShell en={true} page="agents">
      <AgentBoard en={true} />
    </HubPageShell>
  )
}
